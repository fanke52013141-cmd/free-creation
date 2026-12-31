# 千问 AI 平台语音合成、音色设计与音色复刻接入交付台账（2026-12-31）

> 状态：代码、三入口同源与真实桌面验收已完成（已提交本地 `main` 分支，commit 哈希与独立验收步骤见同目录 `83-qianwen-voice-acceptance-handoff-2026-12-31.md`）；第③层「千问真 API Key 付费生成」已在 `qwen-audio-3.0-tts-flash` 上用用户提供的真实收费 API Key 全链路实测通过（30/30 检查通过，`status='passed'`）；模型目录已按要求移除「北京默认地址」「新加坡地址」两个按钮与地域提示行，并在当前 UI 的真 Key 桌面与冷启动重开后复核确认。
> 检查依据：`AGENT_PARITY_SPEC.md` §0 铁律、`AGENT_ACCESS_SPEC.md`、`docs/templates/AGENT_ACCESS_CHANGE_TEMPLATE.md`、`docs/templates/LOGGING_CHANGE_TEMPLATE.md`。
> 持久证据目录：`qa/qianwen-voice-parity-2026-12-31/`（本文件相对路径 `../../qa/qianwen-voice-parity-2026-12-31/`，本机绝对路径 `D:\software\free-creation\qa\qianwen-voice-parity-2026-12-31\`；已被 `.gitignore:31:qa/` 忽略，不污染 Git 工作树；所有文件 SHA256 见 `manifest.json`，总索引见 `SUMMARY.md`）。

## 0. 需求结论与产品边界速览

本次让三个既有节点兼容**千问 AI 平台原生接口**（依据用户提供的三份官方指南）：

- **连接身份**：新增独立连接协议 `protocol = 'qianwen'`、`ProviderSpecId = 'qianwen'`。刻意区别于旧的 OpenAI 兼容聚合 `'qwen'` 通道与网页 Cookie 通道 `'qianwen-web'`，避免把千问原生语音接口（`customization`、`SpeechSynthesizer`、Qwen3 `multimodal-generation`）误路由到 OpenAI 兼容端点。
- **支持地域与端点（含本轮去按钮后的当前 UI 口径）**：
  - 华北 2（北京，默认）：`https://cn-beijing.maas.qianwenaiapi.com/api/v1`（`QIANWEN_DEFAULT_BASE_URL`）
  - 新加坡（国际站）等其它地域端点：后端 `protocol='qianwen'` 与自定义 `Base URL` 能力仍支持 `https://ap-southeast-1.maas.qianwenaiapi.com/api/v1` 等合法地址（本轮未用新加坡真 Key 另建连接实测）。
  - **当前 GUI（按用户最新要求已去掉地域切换按钮）**：`ModelCatalogEditor.tsx` 已移除「北京默认地址」「新加坡地址」两个按钮及地域提示行；选择「千问 AI 平台（语音）」协议时自动执行 `setBaseUrl(QIANWEN_DEFAULT_BASE_URL)` 默认填入北京地址，`Base URL` 输入框保留为普通 `<input>` 可手动编辑。真 Key 真实桌面（`rk01`、`rk02`）与完全冷启动重开后的模型目录均已实测确认两按钮与地域提示行不存在、北京默认地址自动填入。
  - **后端地域限制不变**：音色设计（`voice-design` 的 `voice-enrollment` 模型）仅华北 2（北京）支持；手动将 Base URL 改为非北京地域时，模型验证预检与节点执行仍按能力预检返回 `unsupported`（单测覆盖），不发无效请求。
- **模型预设（`src/shared/qianwen-tts.ts` 的 `QIANWEN_MODEL_PRESETS`）**：

| 型号 `modelId` | 语音合成 | 音色复刻 | 音色设计 | 系统音色（`hasSystemVoice`） | 备注 |
| --- | --- | --- | --- | --- | --- |
| `qwen-audio-4-tts` | ✓ | ✓ | — | ✓ | 合成 + 复刻 |
| `qwen-audio-3.1-tts-plus` | ✓ | ✓ | ✓ | ✓ | 三能力合一 |
| `qwen-audio-3.1-tts-flash` | ✓ | ✓ | ✓ | ✓ | 三能力合一 |
| `qwen-audio-3.0-tts-plus` | ✓ | ✓ | ✓ | ✓ | 三能力合一 |
| `qwen-audio-3.0-tts-flash`（默认） | ✓ | ✓ | ✓ | ✓ | 默认系统音色如 `longanfengyue` |
| `cosyvoice-v3.5-plus` | ✓ | ✓ | ✓ | ✗（无系统音色） | 合成必须填写音色 ID 或连线 `in-voice`，否则 `INVALID_INPUT` |

  实时型号（`qwen-audio-4-live`、`*-realtime-*`、Omni）不属于本次非实时三节点范围，未混入预设。

- **平台规则与三节点落地语义（与 MiniMax 明确隔离）**：
  1. **计费/配额/清理周期**：创建音色免费，合成才计费；复刻与设计的自定义音色**共享 1000 配额**、**1 年未使用被平台清理**（区别于 MiniMax 的 7 天清理）。卡片提示已按千问口径展示，MiniMax 专属参数（如 `languageBoost`、MiniMax 文本校验提示等）在千问模式下隐藏/隔离。
  2. **语音合成（`speech`）**：走 `SpeechSynthesizer`（及对应 Qwen3 端点）。`enableSubtitle` 千问强制 `false`。支持千问独立配置：`qianwenVolume`（0–100，默认 50）、`qianwenPitch`（0.5–2，默认 1）、`qianwenSampleRate`（8000/12000/16000/22050/24000/44100/48000，默认 24000）、`qianwenLanguageHint`（trim 截 16）、`qianwenLanguageType`（Auto/Chinese/English/German/Italian/Portuguese/Spanish/Japanese/Korean/French/Russian，默认 `Auto`）、`qianwenInstruction`（trim 截 500，仅支持指令的模型使用）；格式 `mp3/wav/pcm/opus`；文本上限 `SPEECH_TEXT_LIMITS.qianwen = 100000`（`qwen3-tts*` 前缀单独分支）。默认系统音色仅当模型 `hasSystemVoice === true` 时兜底。
  3. **音色复刻（`tts`）**：契约 `contractVersion` 保持 **4**，端口仍仅 `in-audio` 输入、`out-json` 输出（产 `voice.profile` 音色档案，**不在克隆节点里额外合成音频**，也**不调用 `delete_voice` 删除用户自己的音色**）。请求为 `create_voice`（参考音频以 Data URI 上传）→ `query_voice` 状态确认。参考音频约束 WAV/MP3/M4A、≤10MB、5–60s、采样率 ≥16kHz（界面建议 10–20 秒且含至少 5 秒清晰人声）。`voiceId` 自定义前缀须 1–10 位字母数字，在 `graph.patch`/`node.create` 参数校验层提前以 `CONFIG_INVALID` 拦截。
  4. **音色设计（`voice-design`）**：契约 `contractVersion` 保持 **1**。调用 `create_voice` → 立即 `query_voice` → 用查询响应中的 `preview_audio.data` 直接落盘试听音频并输出 `out-json`（`voice.profile`）+ `out-audio`，**不额外调用 `SpeechSynthesizer`**。`preview_text` 要求 15–200 字，界面与配置往返自动规范化（E2E 实测规范为 29 字并在卡片显示预览长度），`qianwenLanguageHint` 仅允许 `'zh'`/`'en'`（其余归 `''`）。
  5. **音色档案契约与跨域防护**：产出 `voice.profile` 携带 `provider: 'qianwen'`、`provider_id`（连接 ID）与 `target_model`；`VoiceCloneResult`（`src/shared/contracts/index.ts`）新增可选字段 `targetModel?: string` 与 `voiceStatus?: string`（如 `OK`、`DEPLOYING`；`DEPLOYING` 超时时如实返回已登记的 `voice_id` 供后续复用，不重复建音色）。`speech` 的 `in-voice` 在执行器层前置拒绝三类错误使用：非千问音色（跨供应商）、不同千问连接（跨账号/跨地域，`provider_id` 不一致）、`target_model` 与当前合成 `modelId` 不一致——返回明确中文原因且不产生网络调用。
- **模型验证器（统一模型目录 `model.validate`）与节点行为的已知设计差异**：
  - 模型验证器 `src/main/model-host/qianwen-validation.ts` 面向「验证连接与模型是否可用」，因此会在验证后**主动清理自己创建的临时音色**（`delete_voice` 在 `finally` 中 best-effort 执行，不占 1000 自定义音色配额）：
    - `speech.synthesize`：`SpeechSynthesizer`（默认系统音色）+ OSS 音频下载验证。
    - `voice.design`：`create_voice` → `delete_voice`。
    - `voice.clone`：`create_voice` → 等待约 2 秒 `query_voice` → 试听合成 → OSS 下载（不带 `Authorization`）→ `delete_voice`。
  - 这与用户节点语义不同（用户 `tts`/`voice-design` 节点创建出的音色归用户所有、供画布复用，绝不自动删除）。
  - 门禁：缺 `confirmNetwork` 拒 `NETWORK_CONFIRM_REQUIRED`、缺 `confirmCost` 拒 `COST_CONFIRM_REQUIRED`（均在发出任何验证请求前拦截）；未验证模型执行 `model.binding.save` 拒 `MODEL_NOT_VERIFIED`。GUI 模型目录验证与外部 CLI/MCP `model.validate` 共用 `validateQianwenCapability`。

---

## 1. 范围与影响

- **业务 actionId、GUI 入口、CLI/MCP 映射**：
  - 既有网关 IPC actionId（本次在 `docs/local-agent-access/action-coverage.json` 更新 3 条 `note` 登记千问支持，未改 actionId）：`ipc.gateway.speechGenerate`（`speech` 合成）、`ipc.gateway.voiceDesign`（`voice-design` 设计）、`ipc.gateway.audioGenerate`（`tts` 复刻）。
  - 模型目录与连接：`model.connection.save`、`model.validate`、`model.binding.save`（另有 `model.connection.list` / `model.definition.save` 等既有公共入口）。
  - 画布节点与运行：`graph.patch`（`node.create` / `edge.create` / `node.update`）、`node.get`、`graph.get`、`node.execute`、`node.type.list`、`capability.list`。
  - GUI 入口：设置 → 模型供应商/模型目录（`ModelCatalogEditor.tsx` 千问协议、自动预填北京默认地址且可手动编辑的 Base URL 输入框，已按要求移除地域切换按钮与地域提示行、「千问官方型号预设」一键勾选三项能力、三项能力验证按钮与确认弹窗）；画布 `speech` / `voice-design` / `tts` 三节点卡片（`src/renderer/src/nodes/specs/bodies/{speech,tts,voice-design}.tsx` 千问面板与运行按钮、音色档案连线与预览播放器）。
  - CLI/MCP 映射：复用统一公共操作表——MCP 工具名 `graph_patch`、`node_execute`、`model_validate`、`model_binding_save` 等（下划线映射），CLI 子命令 `graph patch`、`node execute`、`model validate`、`model binding save`、`node get` 等，操作 ID 与 GUI 完全同源。
- **新增能力是否同包完成三入口；例外是否有用户明确接受的范围、期限及依据**：是，同包完成，无未验收例外豁免。三节点不在 React 卡片中直连模型 HTTP：卡片点击 → 既有渲染器节点运行链路 → 主进程网关 IPC → 共享 executor；外部 `node.execute` → 同一主进程执行入口与同一共享 executor。模型验证同样由 GUI 验证按钮与外部 `model.validate` 共同调用 `validateQianwenCapability`。
- **功能/修复、受影响文件、兼容比较基线**：
  - 比较基线：`HEAD`（沙箱 `D:\qw-verify-sandbox` 为 `HEAD` + 纯千问切片 + 本任务后续修复；主工作区另含并行会话的 `project-creative` 与 Run 断点恢复切片）。
  - 本任务新建源码（3 个）：
    - `src/shared/qianwen-tts.ts`（千问 Base/预设/参数域校验、地域能力判定、默认模型与系统音色工具）
    - `src/main/gateway/qianwen-voice.ts`（`customization` / `SpeechSynthesizer` / Qwen3 请求封装、响应解析、错误映射、脱敏）
    - `src/main/model-host/qianwen-validation.ts`（三项能力模型验证器与临时音色 `delete_voice` 清理）
  - 本任务新建测试（6 个文件，共 **53** 个测试用例）：
    - `test/qianwen-tts.test.ts`（14）、`test/qianwen-executors.test.ts`（11）、`test/qianwen-validation.test.ts`（9）、`test/qianwen-agent-parity.test.ts`（8）、`test/qianwen-receipt.test.ts`（9）、`test/qianwen-external-access.test.ts`（2）。
  - 本任务修改源码/测试（按职责分组）：
    - 契约与公共定义：`packages/model-contracts/src/index.ts`、`packages/model-runtime/src/runtime.ts`、`src/shared/types/index.ts`（`PROVIDER_SPECS` 追加 `qianwen` 模板）、`src/shared/provider-driver.ts`（`qianwen` 归类 `audio`）、`src/shared/contracts/index.ts`（`VoiceCloneResult` 加可选字段等）、`src/shared/speech.ts`、`src/shared/tts.ts`、`src/shared/voice-design.ts`、`src/shared/node-schemas.ts`、`src/shared/engine/speech-ports.ts`（`in-voice` 端口描述）。
    - 共享执行与参数校验：`src/shared/engine/executors/{speech,tts,voiceDesign}.ts`、`src/shared/agent-access/node-config-fields.ts`、`src/shared/agent-flow/{node-params.ts,video-adapter.ts}`。
    - 主进程网关与入口：`src/main/gateway/{providers.repo.ts,audio.ts,voice.ts,generation-receipts.ts}`、`src/main/ipc/{gateway.ipc.ts,media.ipc.ts}`、`src/main/media/tts-transform.ts`、`src/main/model-host/{http-validation-adapter.ts}`、`src/main/model-smoke.ts`、`src/main/agent-access/project-delete-ops.ts`（外部占用对齐，见 §3）。
    - 渲染层与目录：`src/renderer/src/gateway/ModelCatalogEditor.tsx`、`src/renderer/src/nodes/specs/index.tsx` 与 `bodies/{speech,tts,voice-design}.tsx`。
    - 测试与文档：`test/local-agent-audio-family-gating.test.ts`、`test/paid-family-wiring.test.ts`（文案断言同步）、`test/provider-preset-modality.test.ts`、`src/shared/agent-access/generated/node-contracts.generated.ts`（官方脚本重生成）、`docs/local-agent-access/action-coverage.json`（3 条 note）、`docs/local-agent-access/README.md`、`docs/LOGGING_COVERAGE.md`、本台账。

### 本次顺带修复的两个真实缺陷（对三入口一致性与可用性至关重要）

1. **外部 `node.execute` 被 5xx 残留占位永久锁死（挖出的真实「人能做、Agent 不能做」缺口）**：
   - 现象：千问同步合成在 5xx/超时/网络异常后按防重放设计保留 `tasks` 表中 `kind='speech.synthesize'`、`status='submitted'`、`output IS NULL` 的结果不明占位行。GUI 重新点「生成」时会走到 `gateway.ipc.ts` 挂载的主进程原生人工核对弹窗「解除配音任务拦截」；但外部 `node.execute` 在 `src/main/agent-access/service.ts:495` 统一先过 `assertNoActiveTasks` → `project-delete-ops.ts` `isProjectTaskOccupied`，原实现用 `status NOT IN ('completed','done','success','failed','cancelled')` 把该非在途残留占位当成「项目正被活跃任务占用」，直接抛 `RESOURCE_BUSY`（`phase: 'task-occupancy'`），永远走不到人工核对弹窗（E2E 第 10 轮实测重试 45 秒持续 `RESOURCE_BUSY`）。
   - 最小安全修复：
     - `src/main/gateway/generation-receipts.ts` 新增导出 `isGenerationReceiptTaskActive(taskRowId: string): boolean`（仅查询模块内 `active` 集合，该集合只在 `withGenerationReceipt` 执行期间 `add`、在 `finally` 删除，代表本进程真实在飞任务）。
     - `src/main/agent-access/project-delete-ops.ts` 抽出 `hasOccupyingTaskRows`：通用非终态 `tasks` SQL 排除「非本进程在飞的 `speech.synthesize` + `submitted` + `output IS NULL` 残留行」，另查这类残留行仅当 `isGenerationReceiptTaskActive(row.id) === true` 才判占用。
   - 边界保持不变（没有放松并发安全）：`speech.synthesize` 的 `running`、本进程在飞的 `submitted`、`video` 的 `submitted`（真实远端异步在途视频任务）、`external_runs` `accepted`、各 flow 占用条件与 `isGuiRunBusy` 一律照原样拦截；放行到网关后仍由 `withGenerationReceipt` 按确定性回执 `id` 精确拦截——未获人工确认前抛 `TASK_OUTCOME_UNKNOWN`（0 次新 POST）；人点「确认未受理」仅删除匹配占位行且本次仍抛 `GENERATION_REJECTED`（0 次新 POST）；必须人再次显式执行才发出 1 次新 POST。
   - 证据：单测 `test/qianwen-receipt.test.ts` 新增 3 个用例（总计 9/9 通过）；真实桌面 + 外部 CLI 第 11 轮 E2E 完整闭环通过（见 §5）。
2. **全量/定向测试暴露的 3 处千问接入失配**：
   - `PROVIDER_SPECS` 补 `qianwen` 模板 + `guessModelModality` 对 `qianwen` 返回 `'audio'` + `test/provider-preset-modality.test.ts` 按 `acceptsSpeechProvider` 契约补 `qianwen` 后端分支与默认型号断言（该文件由 1 败变为 8/8 通过）。
   - `src/shared/tts.ts` `parseTtsConfig` 恢复 `const backend: TtsBackend = 'minimax'` 再派生 `resolvedBackend`（兼容 `node-ui-decisions` 对字面声明的静态契约，同时保留千问解析），`node-ui-decisions` 该条断言恢复通过。
   - `speech-ports.ts` 非千问 `in-voice` 端口描述恢复包含原有「连接上游 MiniMax 音色设计或语音克隆节点…」关键句（千问提示并列表述），并用 `CANVAS_NODE_CONTRACTS_WRITE='1'` 官方导出测试重生成 `node-contracts.generated.ts`（无写模式漂移检查通过）。

- **用户路径、相关 operationId/operationVersion、nodeType/contractVersion**：
  - 节点与 `contractVersion`（均保持不变）：`speech` cv4、`tts` cv4、`voice-design` cv1。
  - 端口：
    - `speech`：IN `in-text`（text）+ `in-voice`（`voice.profile`）/ OUT `out-audio`（audio）。
    - `tts`：IN `in-audio`（audio）/ OUT **仅 `out-json`**（`voice.profile`）。
    - `voice-design`：IN `in-text`（text）/ OUT `out-json`（`voice.profile`）+ `out-audio`（audio）。
  - 连线结构：`from: { nodeId, portId }, to: { nodeId, portId }`；画布持久化节点 ID 形如 `'shape:...'`，`node.create` 支持 `ref` 临时引用解析。
  - 操作与版本（读自主库 `contracts.json`）：`model.connection.save` v1（write）、`model.validate` v1（write）、`model.binding.save` v1（write）、`graph.patch` v1（write）、`project.open` v1（write）、`project.save` v1（write）、`node.execute` v1（execute）。
- **接入影响**：修改（既有节点新增后端分支与参数域、模型目录新增协议枚举值、占用判定对齐在途回执语义）；主流程复用公共网关、公共 executor、公共模型验证与公共回执/幂等台账。
- **不涉及的理由；是否只影响外观且无业务/错误/保存行为变化**：不涉及「纯外观/静态文案」豁免——本包新增真实网络执行路径、参数校验与失败回执分支，已按完整业务变更执行日志门禁、契约门禁、外部接入影响检查与真实环境验收。
- **当前各入口 UI / MCP / CLI / HTTP 的 planned/implemented/verified/excluded 状态**：
  - 三节点千问后端：UI / MCP / CLI 在 `qwen-audio-3.0-tts-flash` 上均为 implemented 且**已在第③层真 Key 付费链路 verified**（同时保留早期受控上游与真实 401 层证据）；无独立公开 HTTP 业务服务面（桌面内部走既有 IPC / 本地 Agent 通道）。
  - `model.validate` 千问三项能力：UI / MCP / CLI 在 `qwen-audio-3.0-tts-flash` 上均为 implemented 且**真 Key 验证 `verified`**（验证临时音色已由 `delete_voice` 自动回收，三项能力绑定成功并跨进程持久）；其它预设型号（如 `3.1-tts-*`、`4-tts`、`cosyvoice-v3.5-plus`）未用真 Key 逐个实测权限。
  - 非北京地域 `voice.design`、实时语音型号（`qwen-audio-4-live` 等）、网页 Cookie 通道复用到本三节点：excluded（本包明确不支持并给出提示）。

## 2. 公共契约与各入口

- **公共 handler 与事务/提交拥有者**：
  - 节点执行：`src/shared/engine/executors/{speech,tts,voiceDesign}.ts` 为 GUI 与外部 `node.execute` 的唯一业务执行器；`tts` 的千问参数转换与音色登记在 `src/main/media/tts-transform.ts` 的千问分支（`transformQianwenTts`）与 `src/main/gateway/voice.ts`，`speech` 经 `src/main/gateway/audio.ts` → `src/main/gateway/qianwen-voice.ts` 发出请求。图与运行提交由主进程项目/执行服务与 SQLite 事务拥有，React 卡片不直接持有模型 HTTP 调用。
  - 模型验证：`src/main/model-host/qianwen-validation.ts` 的 `validateQianwenCapability` 由 GUI 模型目录验证与外部 `model.validate` 共用；连接与绑定写入走既有 `model.connection.save` / `model.binding.save` 事务处理器。
- **输入/输出/配置Schema、正文与端口、动态字段、固定输入/资产**：
  - `SpeechConfig` 增可选千问字段（`qianwenVolume`、`qianwenPitch`、`qianwenSampleRate`、`qianwenLanguageHint`、`qianwenLanguageType`、`qianwenInstruction`），`SpeechBackend` 增 `'qianwen'`；`TtsConfig` 的 `TtsBackend` 增 `'qianwen'` 与 `qianwenLanguageHint`，千问 `formats` 为 `['mp3','wav']`；`voice-design` 增 `qianwenLanguageHint`（`'zh'`/`'en'` 或 `''`）。
  - 配置落盘于节点 `config`（内部结构经 `props.config` / 序列化 `params.config` 公共序列化），用户正文落盘于 `text`（内部 `content.text`），运行记录与结果走 `meta.nodeRun` / `meta.nodeResult`（内部 `exec` 及结果存储公共结构），未发明私有旁路存储。
  - 固定资产输入：`tts` 参考音频经既有 `pickMedia` 媒体导入机制转为 `referenceAudioId`/媒体引用，执行时从本地媒体库读取并转 Data URI（E2E 真实上传 6 秒 WAV 验证）；音色引用经 `in-voice` 端口连接 `voice.profile`（`out-json`）。
  - 动态字段校验：`node-config-fields.ts` 的 `agentNodeConfigIssue` 在 `node.create` / `graph.patch` 阶段校验千问 `voice-design`/`tts` 的 `voiceId` 前缀（1–10 位字母数字）与后端配置合法性，违规返回 `CONFIG_INVALID`。
- **是否新增/删除/收紧参数、结果、错误或能力限制；版本及兼容结论**：
  - 仅**加性**变更：协议枚举新增 `'qianwen'`，配置对象新增可选字段，`VoiceCloneResult` 新增可选 `targetModel` / `voiceStatus`；无删除字段、无收紧既有枚举、无修改既有 `operationVersion`、无改变三节点 `contractVersion`。
  - `contracts.json` 相对 HEAD 精确叶子对比（`scripts/contract-leaf-diff.cjs` 输出存 `logs/contract-leaf-diff.json`）：
    - 沙箱基线对比：HEAD 212 操作 / 34 节点 → 沙箱 212 操作 / 34 节点（本任务未新增操作条目，复用既有公共操作）。主工作区 `contracts.json` 随并行会话演进：14:04 为 219 操作 / 34 节点，交付前 15:08 最终只读门禁复核时为 **222 操作 / 34 节点**（多出的操作均来自并行会话的 Run 断点恢复/创作档案等切片，非本任务新增操作）。
    - 全文件仅 **14 处数组下标叶子差异**：位于 `model.connection.save` 的 `inputSchema.properties.protocol.enum` 与 `outputSchema.properties.data.properties.protocol.enum`（各 7 处下标变化），实质是在原下标 5 处插入 `"qianwen"`：原 11 个枚举值（`openai`…`custom`）全部原序保留，插入后共 12 个枚举值（主库实测顺序：`openai,openai-compatible,anthropic,google,minimax,qianwen,volcengine,openrouter,toapis,vidu-cli,dreamina-cli,custom`）。旧客户端不传 `qianwen` 时行为完全不变 → **向后兼容**。
    - `node-contracts.generated.ts` 相对 HEAD 为 4 行端口/节点描述文案变化（`speech` `in-voice`、`tts` 节点与 `out-json`、`voice-design` `out-audio` 补充千问适用说明），无端口增删或 Schema 类型收紧。
- **Registry/NodeAccessSpec/生成目录/CLI帮助/MCP工具/HTTP契约的同步处理**：复用既有 Registry 与 NodeAccessSpec 条目，无需新增节点类型或新工具；`node-contracts.generated.ts` 用官方测试写模式重生成并通过无写漂移检查。`contracts.json`、`change-impact.json`、`action-inventory.json` 在沙箱通过 `node scripts/check-agent-access.cjs --write --accept-contract-change --reason "..."` 刷新后全部只读门禁通过；主工作区这三个生成/影响文件同时承载并行会话改动，本任务未整文件覆盖它们——实测当前主工作区只读 `npm run verify:agent-access` 与 `npm run guard:agent-parity` 亦双双退出码 0（详见 §5）。
- **是否存在 UI 私有业务或适配器重复逻辑；如何消除**：无 UI 私有模型调用。卡片仅做平台选项展示、字段显隐与前端预校验提示（非法前缀禁用运行、预览文本长度规范），真实参数规范化与平台协议调用集中在 `qianwen-tts.ts` / 共享 executors / `qianwen-voice.ts`；`node.get` 读取的配置、正文与结果与 GUI 保存内容完全一致。
- **旧节点、旧配置、旧客户端和项目保存恢复的处理**：`SpeechConfig`/`TtsConfig` 默认后端仍为 `'minimax'`（`parseTtsConfig` 与 `speech` 默认解析均保持 MiniMax 默认），MiniMax 既有默认 `voiceId`（留空兜底 `male-qn-qingse`）、`languageBoost` 行为不变。冷启动重开实测（`reopen-receipt.json`）：连接 `protocol='qianwen'`、模型定义与三项 `verified` 验证记录、三节点 `config`/`previewText`/`voiceId` 前缀/正文、`vd→sp` 连线、`graphVersion`（6→6 且 `unsaved=false`）、`voice-design` 与 `speech` 运行结果序列化逐字段相等、媒体文件字节数不变、重开即渲染出 GUI 音频播放器。

## 3. 版本、副作用与恢复

- **目标 projectId、实例/dataStore、expectedGraphVersion/expectedSemanticRevision**：所有外部写操作（`graph.patch`、`project.save`、`node.execute`）携带 `projectId`、`expectedGraphVersion`（节点执行/图写按当前服务契约校验图版本），实例绑定 `--data-dir`（与桌面 `CANVAS_DATA_DIR` 同一隔离数据根）。多项目占用判断按 `project_id` 过滤（单测覆盖其他 `projectId` 不被本项目占位误判）。
- **幂等作用域、意图绑定、同key不同参数、回执过期和崩溃窗口**：
  - 外部命令幂等沿用 `agent_idempotency` 与 `idempotencyKey`（同 key 不同参数按既有公共幂等约束拒绝；`expectedGraphVersion` 过期拒绝）。
  - 千问同步合成走 `withGenerationReceipt` 生成回执台账：确定性 `tasks.id = batch + ':' + index`（`batch` 为含 `operation`、输入参数、`generation`、`connection` 等意图参数的 SHA256 摘要 `'rg-...'`），并将连接哈希写入 `input` 校验——**同输入换连接报 `PROVIDER_DRIFTED`（未发新请求）**，同输入同连接在上次结果不明时命中同一回执占位。
  - 千问同步合成无远端异步 `taskId`，因此 `withGenerationReceipt` 对千问同步调用**绝不调用 `journal.accepted()`**、不伪造可恢复任务号。4xx 判定供应商明确拒绝 → `journal.rejected()` 删除 `submitted` 行并抛 `GatewayError('GENERATION_REJECTED', detail)`；5xx / 超时 / 网络错误 / 200 缺音频等结果不明 → 保留 `status='submitted'`、`output IS NULL` 行并抛 `GatewayError('TASK_OUTCOME_UNKNOWN', ...)`。
- **图写范围、UI未保存修改、租约/占用、审核和人工门禁**：
  - `node.execute` 与 GUI 卡片执行共用网关执行前检查与占用规则；主进程原生人工核对弹窗 `dialog.showMessageBox`（标题「解除配音任务拦截」，文案含核对与供应商提示，按钮 `['确认未受理，解除拦截', '保留原任务']`，60 秒超时默认选「保留原任务」）属于主进程拥有的人工决定，注释明确 `Main-owned human decision; never supplied by the generation request`——请求体参数无法伪造确认标志。
  - 本次 `project-delete-ops.ts` 的修改让外部 `node.execute` 与 GUI 到达**同一个**人工核对弹窗：外部前置占用只拦截「本进程真实在飞」的任务（`isGenerationReceiptTaskActive` 或 `running` 等其他活跃状态），非在途的历史 `submitted` 占位交由网关回执层 + 人工弹窗裁决。
  - 证据说明：在自动化 E2E 中，弹窗本身由主进程真实弹出机制触发（脚本记录弹窗 `title`/`message` 与触发次数并断言标题、文案关键词），**弹窗按钮点击结果**由测试注入的 `__qwConfirmResponse` 值控制（`1` = 保留原任务，`0` = 确认未受理）；已验证 `dialog.showMessageBox` 确实被真实调用 2 次且业务层严格按返回分支执行，未在无人干预下由脚本绕过确认参数直接调内部释放 API。
- **破坏性操作的impactToken/等价确认、目标修订、影响摘要、主体、有效期与重试；与幂等键/人工确认的区别**：本包未新增破坏性图删除动作；`delete_voice` 只出现在**模型验证器清理自身刚创建的临时音色**分支（best-effort `finally`），用户 `tts`/`voice-design` 节点永不删除用户音色。配音占位解除走上述主进程原生人工弹窗确认（区别于幂等键：幂等键防同请求重复提交，人工确认防「上次请求可能已被供应商扣费执行」被盲目重发）。
- **accepted / completed / saved 分别代表什么；任务/命令/远端ID怎样关联**：
  - `accepted`（命令回执状态 `completed` 表示外部操作命令执行完成）：命令已受理并完成处理，不等于模型生成成功——必须看返回 `data.state`（如 `completed`/`failed`）。E2E 中 5xx 与 4xx 的 `node.execute` 命令层 `state` 为 `failed`、`error` 为 `NODE_EXECUTION_FAILED`，底层回执错误码分别为 `TASK_OUTCOME_UNKNOWN` / `GENERATION_REJECTED`。
  - `completed`（节点运行状态）：供应商音频已下载、OSS 响应音频落盘为本地媒体文件、输出写入节点结果（`out-audio` 或 `out-json` 音色档案）且结果持久化。千问同步调用无供应商异步任务 ID，本地以确定性回执 `id`（`rg-...`）与本地 `runId`/`taskId`（如 `run-myb5davs-244f1ec7`）关联。
  - `saved`（`project.save` / `Control+s` 完成且 `graph.get` `unsaved=false`）：画布节点配置、正文、连线与图修订已落盘；媒体二进制文件独立持久在数据根媒体目录。
- **等待超时、断线、取消、unknown、保存失败、重开后的核对策略**：5xx/超时/断网进入 `TASK_OUTCOME_UNKNOWN` 保留占位，页面与外部 `node.get` 如实显示失败/未知而非成功；恢复后任何重试先查占位，未获人工核对确认绝不重发 POST；确认解除占位仅删行不自动重跑，由用户/Agent 再发一次显式执行；若换连接则 `PROVIDER_DRIFTED` 拒绝。`signal.aborted` 取消与 `PROVIDER_DRIFTED` 在验证器中原样重抛且不重复发失败终态。
- **文件/媒体/导出路径、临时提交、重映射、凭据剥离与不完整结果**：
  - 合成结果仅在上游返回有效音频 URL 后发起 OSS 下载（不带 `Authorization` 头）并落盘到数据根媒体目录，写入 `media` 表与节点 `out-audio`；失败/4xx 不写入伪造音频文件。音色档案为 JSON（`voice_id`、`provider`、`provider_id`、`target_model` 等），不包含 API Key。
  - 连接 API Key 存于本地凭据存储；MCP `model.connection.save` 响应与 `listConnections` preload 回读均**不回传明文 `apiKey`**（实测 `apiKeyEchoed: false`、`hasApiKeyField: false`）；E2E 两份回执 JSON 与持久化文本日志经 `sk-[A-Za-z0-9_-]{10,}` 扫描（剔除测试专用假 Key 常量自身）匹配数为 **0**。
  - **项目导出与跨库导入实测（未改动导出/导入公共业务代码，第③层真 Key 专项实测通过）**：在真实桌面 + 公共 CLI 下对含千问节点与 5 段真实音频的项目执行 `project.export`：生成 `.canvasbundle`（ZIP 容器）1,184,366 B，SHA256 与回执一致、`missingMediaCount=0`、9 个条目，包内 `project.json` 含两个真实 `voice_id`，逐条目与整包扫描**明文 Key / Base64(Key) / URL 编码 Key 均为 0**。随后在全新空数据目录（0 项目、0 连接）启动全新真实桌面并保持运行，走公共 CLI `project.import` 导入：`committed=true`、SHA256/字节一致、`nodeCount=9`、`edgeCount=2`、`mediaCount=5`、`missingMediaCount=0`，全部 5 个媒体二进制在新库 SHA256 逐一命中、`project.json` 不引用旧库绝对路径；再在同一新库桌面 `project.open` 打开导入项目，GUI 卡片渲染出原 `voice_id`，参数与重映射后的参考语音完整呈现，且**新库模型连接数仍为 0（连接与加密 API Key 不随项目包导入）**，卡片如实提示需在新环境添加并验证千问连接；关闭桌面后全库 53 个文件（含 `app.db`）扫描明文 Key 命中 0（证据：`realkey-receipt.json` 第 25、29–30 项、`details.importRoundTrip`、`qianwen-realkey-export-sample.canvasbundle`、截图 `rk05`）。含加密凭据副本的全部临时测试数据目录（`qw-realkey-IGTncp`、`qw-import-*`）均已物理删除（`dataDirRemoved=true`）。

## 4. 日志

- **[日志检查模板](LOGGING_CHANGE_TEMPLATE.md) 引用或不涉及依据**：已按该模板与 `LOGGING_SPEC.md` 自查，覆盖清单更新于 `docs/LOGGING_COVERAGE.md` 文末「千问语音合成、音色设计与音色复刻」段（同时写明指向本台账的链接）。沙箱 `npm run verify:logging` 与包含日志门禁的 `npm run guard:agent-parity` 均退出码 0。
- **入口受理/拒绝与唯一业务终态分别由哪层记录**：
  - 外部命令（`model.validate`、`model.binding.save`、`node.execute`、`graph.patch` 等）的受理、参数/权限/门禁拒绝（如 `NETWORK_CONFIRM_REQUIRED`、`COST_CONFIRM_REQUIRED`、`MODEL_NOT_VERIFIED`、`CONFIG_INVALID`）与命令终态由主进程本地外部接入公共服务层统一记录；节点业务运行的开始与**唯一**运行终态由公共节点执行器/运行管线记录，节点 executor 与 `tts-transform.ts` 不重复发送节点级成功/失败终态。
  - 模型验证与阶段转换记录细粒度诊断事件（见下表）。`project-delete-ops.ts` 本次改动为纯只读占用判定调整，不发网络请求、不改业务终态，不新增重复业务事件。
- **新增关联字段、事件允许列表、脱敏验证与覆盖清单更新**：

| 路径 | 日志事件或当前 trace 阶段 | 哪层负责 | 关联 ID | 允许记录的字段 | 敏感信息排除 |
| --- | --- | --- | --- | --- | --- |
| 开始/输入/模型能力 | `model.request.started`（预检通过且即将发请求时恰好一次） | `qianwen-validation.ts` | `traceId`、`requestId`、connection/model 标识 | `operation`、模型 ID、阶段 | 不含 `apiKey`、不含完整请求体 |
| 成功/输出/提交 | `model.request.completed`；节点产物结果归公共执行器终态 | `qianwen-validation.ts` / 公共执行器 | `traceId`、`requestId` | `operation`、状态、耗时（允许列表字段） | 不记 OSS 签名 URL、不记音频 base64 |
| 校验失败/业务失败 | 预检 `unsupported` 返回状态（不重复发 `model.request.failed`）；网关/执行器业务失败由公共层记终态并带 `phase` | 公共执行器/网关 + `tts-transform.ts` `node.stage` | `traceId`、节点 ID、运行 ID | `phase`（如 `configuration`/`reference-audio`/`voice-registration`）、`operation`、`INVALID_INPUT`/`GENERATION_REJECTED` 等 code | `privateValues`（`config.voiceId`、`referenceAudioId`、`qianwenLanguageHint`）仅作受控私有诊断参数，不入公开 message |
| 网络失败/超时 | `model.request.failed`（排除 `PROVIDER_DRIFTED` 与 `signal.aborted` 原样重抛路径）；合成结果不明保留 `submitted` 回执 | `qianwen-validation.ts` / `generation-receipts.ts` | `traceId`、回执 `id`（`rg-...`） | `phase`、HTTP 状态码、`TASK_OUTCOME_UNKNOWN` | 回执 `message` 中 `request.secret`（API Key）替换为 `***` |
| 重试/取消/人工核对 | `task.control.started`（「请求人工核对未受理的配音任务」）与 `task.control.completed`（「人工确认解除配音任务占位」`state:'released'` / 「配音任务占位保留」`state:'unknown'`）；取消重抛 | `generation-receipts.ts` | 回执 `id`、`traceId` | `state`（`released`/`unknown`）、动作描述 | 不记 Key、不记原始响应体 |
| 重启恢复/回滚 | `submitted` 占位跨进程持久保留，重启后首次执行仍由回执层拦截并请求人工核对 | `generation-receipts.ts` + `tasks` 表 | 回执 `id` | 回执状态、`output IS NULL` 判定 | 无敏感信息入库 |

- **日志拒写不影响结果；业务账本拒写会阻断副作用，两类测试证据**：诊断日志写入异常不改变业务返回（沿用 `ctx.trace` / `emitDiagnosticsEvent` 隔离语义）；而 `generation-receipts.ts` 中业务回执台账写失败会阻断或拒绝继续副作用（`generation-receipts.ts` 第 227 行附近：回执未能保存抛 `TASK_OUTCOME_UNKNOWN`「任务回执未能保存，请核对原任务」），防止无台账保护发付费请求。E2E 与回执单测覆盖了回执保留/删除行为，`verify:logging` 门禁通过；未单独注入「logger 抛错」的千问专项故障用例（复用公共底座既有行为）。
- **日志检查未勾项诚实声明**（对照 `LOGGING_CHANGE_TEMPLATE.md` §4）：正常路径唯一终态、失败 `phase`、超时/重试防重放、假密钥与正文不入诊断输出、无逐 token 轮询事件（非流式同步调用）、新旧记录可读、`LOGGING_COVERAGE.md` 已更新、定向门禁已跑——均有实现与测试支撑；**「日志接收/写入失败不会改变业务结果」未在本包新增专项故障注入测试**（依赖公共底座既有隔离），在此如实标明边界。

## 5. 验证证据

> 三层证据严格分离（遵循「只认真实环境验收、离线测试不能冒充真实平台验收」原则）：
> - **第①层 工程/离线验证**：官方 Vitest runner（隔离 `CANVAS_DATA_DIR` 全新 SQLite）单测/契约测试、沙箱 `typecheck`、`eslint`、`build:production` 与接入/铁律/日志门禁。证明代码逻辑、契约一致性和静态质量，不等于真实供应商验收。
> - **第②层 真实桌面 + 真实外部入口 + 假 Key 401 / 受控上游模拟**（早期内部闭环层，去按钮前 UI 快照见 `01`–`05` 与 `receipt.json`）：
>   - 使用沙箱最新 `npm run build:production` 生产构建（`out/main/index.js`，含 `BUILD_ENTRY_CHECK` 6 项 required、0 QA 入口）在真实 Windows Electron 桌面窗口运行；启动参数带 `--user-data-dir` 独立 Chromium profile、`--local-agent-access` 与官方源码构建开发授权绕过 `CANVAS_LICENSE_DEV_BYPASS: '1'`（仅跳过本地 TPM 授权门，**不是安装包发行版验证**）。
>   - 外部调用全部来自**真实独立 CLI 子进程**（`out/main/local-agent.js`）和**真实 MCP stdio 子进程**（`StdioClientTransport` + SDK `Client` 真实 JSON-RPC 握手与 `callTool`），读写真实 `app.db` SQLite 与真实磁盘媒体文件。
>   - **真实上游连通子层（`mode = 'passthrough'`）**：Electron main 原生 `fetch` 对千问域名 **0 拦截**，携带测试假 Key 直连真实 `cn-beijing.maas.qianwenaiapi.com/api/v1` 的 `SpeechSynthesizer`，真实收到上游 **HTTP 401 `Invalid API-key provided`**，模型验证如实返回 `status: 'failed'`、提示「鉴权失败，请检查供应商的 API Key 与模型权限（HTTP 401）」，且回执中密钥已脱敏（证明 DNS/TLS/北京域名/原生 API 路径/请求信封/鉴权响应解析全链路真实可达且零计费）。
>   - **受控上游子层（`mode = 'ok'` / `'fail400'` / `'fail500'`）**：仅在 main 进程最外层 `fetch` 对千问接口域名和模拟 OSS 域名 `mock-qianwen-oss.invalid` 做响应模拟（返回合法 JSON 或测试生成的正弦 WAV，模拟 OSS 下载校验无 `Authorization` 头），**其余所有业务代码路径（preload IPC、主进程网关、共享 executor、模型验证器、参数校验、SQLite 回执与媒体表、本地音频文件落盘、画布卡片渲染、外部 CLI/MCP 进程通信、人工核对弹窗机制）均为真实生产实现**。该层验证的是本软件内部与三入口业务闭环，不冒充千问付费推理成功。
> - **第③层 千问真 Key 付费全链路（本轮已完成，30/30 全部通过）**：
>   - 加载沙箱最新的「去地域按钮」生产构建 `out/`（去按钮后重新执行 `npm run build:production` 退出码 0，日志 `logs/ui-remove-build-production.log`），用用户提供的真实收费千问 API Key（仅从环境变量 `QW_REAL_API_KEY` 传入测试进程，绝不写入脚本文件、回执或台账）直连 `https://cn-beijing.maas.qianwenaiapi.com/api/v1`，**全程 0 mock、0 上游拦截**，真实桌面 GUI、真实独立 CLI 子进程、真实 MCP stdio 子进程、真实 SQLite 与媒体落盘协同执行。
>   - 总回执 `realkey-receipt.json`（`E\realkey-receipt.json`）：`status: 'passed'`，**30/30 `checks` 通过**（前 28 项覆盖真 Key 三项验证/临时音色清理/绑定、5 节点真付费画布执行、幂等重放零副作用、`project.export` 与 Key 扫描、完全冷启动重开全恢复；第 29–30 项覆盖在全新空数据目录中运行真实桌面执行 `project.import` 与 `project.open` 跨库恢复），脱敏诊断摘录 `realkey-diagnostics-extract.jsonl`，当前 UI 真 Key 截图 `rk01`–`rk05`（见下方证据表）。
>   - 测试环境工程经验（非产品缺陷）：隔离数据根未激活商业 license vault 时连接 Key 以 `enc:`（Electron `safeStorage`）加密写入；新版 Electron 的 OSCrypt 密钥存于 `--user-data-dir` 下的 `Local State`（非纯机器 DPAPI）。跨进程测试若换全新 `--user-data-dir` 而未携带基准 `Local State`，本地解密密钥失败抛 `PROVIDER_NO_KEY`（在 `withGenerationReceipt` 之前本地抛出，零网络请求、零回执占位、零计费）。测试侧携带同一 OSCrypt `Local State` 后跨进程解密正常；GUI 留空 API Key 保存不会覆盖已存 `secret_ref`。所有含加密密钥副本的测试数据根在验收完成后已彻底删除。

### 勾选检查项（模板原文）

- [x] 所有新增/修改GUI业务动作均映射到CLI和MCP；不能只登记类型或只验证普通运行按钮。
- [x] GUI/CLI/MCP的正文、配置、端口、引用顺序、正式结果与保存重开有适用的一致性证据。
- [ ] 多画布目标、宿主占用、其他项目隔离、发行版/依赖和人工协作边界已检查。
- [x] Registry完整性与各入口暴露集合一致。
- [x] Schema/生成产物未过期；版本差异有兼容结论。
- [x] 桌面与外部调用保存出的配置、正文、端口结果和产物一致。
- [x] 重复提交、修订冲突、占用和未支持动作有正确结果。
- [x] 适用的失败/取消/unknown/恢复不会伪造成功或重放副作用。
- [x] 保存关闭重开、媒体入库/导出及敏感信息排除已验证。
- [x] 接入覆盖清单、日志覆盖清单和用户说明与当前支持状态一致。
- [ ] 运行已落地的定向门禁及现有完整 verify；未落地脚本不写成通过。

**逐条勾选依据与未勾项原因**（编号对应上方 11 项）：

1. **[x]** 未新增旁路私有动作；三节点运行（`node.execute` + 共享 executor）、图创建与连线（`graph.patch`）、配置与结果读取（`node.get`/`graph.get`）、模型连接保存（`model.connection.save`）、模型验证（`model.validate`）与能力绑定（`model.binding.save`）全部在真实 CLI 与 MCP stdio 子进程实测执行。且第 11 轮真实验证了外部 CLI 触发主进程原生人工核对弹窗的链路（非只测 GUI 按钮）。
2. **[x]** `previewText` 规范化结果由外部 `node.get` 同源读回一致；`vd.out-json → sp.in-voice` 音色档案经外部 `node.execute` 被 `speech` 真实消费；`tts` 单参考音频（`in-audio`）输入与固定输出契约（仅 `out-json`）一致；两份回执与冷启动重开验证了配置/正文/端口结果/保存重开一致性。
3. **[ ] 未勾满**：已验证**其他项目隔离**（`qianwen-receipt.test.ts` 断言其他 `projectId` 的占位不误判本项目）、**宿主占用边界**（本进程在飞 `submitted`、`running`、`video` `submitted`、`external_runs` `accepted` 仍判占用，残留非在途配音占位不误判锁死）以及**单桌面 + 外部 CLI/MCP 并发协作与人工门禁**。**未验证**：多桌面窗口同时人工操作同一画布的多画布交互边界、安装包/发行版打包后的依赖与运行边界（本次仅测生产构建 `out/` 目录 + `CANVAS_LICENSE_DEV_BYPASS` 启动，未打 NSIS/安装包）。
4. **[x]** 沙箱（去按钮最新切片，212 ops / 34 nodes）`npm run verify:agent-access`、`npm run guard:agent-parity`、`npm run verify:logging` 退出码均为 0（日志 `logs/ui-remove-gate-*.log`）；主库 `npm run verify:agent-access` 与 `npm run guard:agent-parity` 在 14:04 双双退出码 0，14:14 后因并行会话持续修改受保护源码并刷新 `contracts.json`（219→222 ops）出现短暂 `Generated contract is stale` 退出码 1（与千问源码无关，本任务从未替并行会话执行 `--write` 或覆盖共享契约快照），交付前 **15:08 主库只读复跑两者均恢复退出码 0**（222 ops / 34 nodes、237 IPC + 49 canvas 分母审计与日志门禁全过，原始日志 `logs/main-gates-final.log`）；`node.type.list` / `capability.list` 返回 `contractVersion` 不变（`speech` 4、`tts` 4、`voice-design` 1）；`test:contract` 337/337 通过。
5. **[x]** 生成产物（`contracts.json`、`action-inventory.json`、`node-contracts.generated.ts`）通过未过期/无漂移门禁（含 15:08 主库最终只读复核）；千问切片相对 HEAD 的契约语义增量仅为 `protocol` 枚举纯加性插入 `'qianwen'`（沙箱 212→212 的 14 处数组下标 diff 已逐条核对为同一插入位移；主库多出操作来自并行会话），`operationVersion` 与 `contractVersion` 均未变，向后兼容结论明确。
6. **[x]** 第 11 轮 E2E 与冷启动重开脚本从外部 CLI `node.get` 读取的 `config`（`backend: 'qianwen'`、`providerId`、`modelId`、`voiceId` 前缀、`previewText`）与 GUI 卡片展示、落盘 `project.json` 一致；`speech` 外部 CLI 运行后画布卡片真实渲染 `.node-audio-player`，`voice-design`/`tts` GUI 点击运行后卡片真实显示生成的 `voice_id`。
7. **[x]** 幂等键（每次调用传唯一 `idempotencyKey`，外部同 key 机制沿用公共台账）、`expectedGraphVersion` 修订保护、占用对齐（在途任务/跨项目/非配音活跃任务）、未支持动作与参数校验（非法前缀 `CONFIG_INVALID`、非北京设计 `unsupported`、缺确认 `NETWORK_CONFIRM_REQUIRED`/`COST_CONFIRM_REQUIRED`、未验证模型 `MODEL_NOT_VERIFIED`）均有测试或真实运行证据；`project-state-repair.test.ts`（17 项）通过。
8. **[x]** 真实 SQLite 回执 + 真实 CLI 闭环（第 11 轮 E2E checks 第 26–29 条）：
   - `fail400` 连跑 2 次：各发恰好 1 次 POST，SQLite 残留 `submitted` 占位 **0 行**，无需弹窗即可立即重试；
   - `fail500`：节点 `state='failed'`，**恰好 +1 次 POST**，直读 `app.db` 确认保留 **1 条** `submitted` 占位行；
   - 上游恢复为正常后，外部 CLI 再次 `node.execute`：真实触发原生弹窗（选「保留原任务」），结果 `failed`、**0 次新 POST**、SQLite 仍保留 **1 行**占位；
   - 再次外部 CLI `node.execute` 并在弹窗选「确认未受理」：第二次真实触发弹窗（两次 `title` 均为「解除配音任务拦截」且 `message` 同时含「核对」「供应商」），本次 `state='failed'`、**0 次新 POST**、SQLite 占位删除为 **0 行**；
   - 紧接着再次显式执行：状态 `completed`、**恰好 +1 次新 POST**、SQLite **0 残留占位**。全程无伪造成功、无盲目重放扣费请求。
9. **[x]** 全部子项已在真 Key 环境实测通过：**保存关闭重开**——真 Key 冷启动重开（`realkey-receipt.json` 第 26–28 项）：关闭 MCP 与整个桌面后，以**全新 Electron PID + 全新 Chromium `user-data-dir` profile**（携同一 OSCrypt `Local State`）冷启动原 `CANVAS_DATA_DIR`，两个真实 `voice_id`、外部 CLI `node.get` 五节点 `exec='success'`、5 段音频 SHA256 与 `spClone` `mediaId` 逐一保持不变、`out-audio` 持久化完整，GUI 卡片渲染出完整 `voice_id`、音色设计试听播放器与合成卡内播放器均可见（`vdPlayerVisible=true`、`spPlayerVisible=true`），模型目录三项「已验证」持久且无地域按钮（旧受控模拟层 `reopen-receipt.json` 6/6 作为 A 层历史记录保留）；**媒体入库**（GUI 真实文件导入种子人声 WAV 并用于克隆）与真实 OSS 音频下载落盘；**导出与跨库导入**（`project.export` `.canvasbundle` 1,184,366 B、`missingMediaCount=0`、明文/Base64/URL 编码 Key 扫描全 0；导入全新空库 `project.import` `committed=true`、5 段媒体哈希全命中、新库 GUI `project.open` 渲染 `voice_id`、新库连接数为 0 不导入凭据、新库全目录含 `app.db` 53 个文件扫描 Key 为 0，见 `details.importRoundTrip` 与截图 `rk05`）；**敏感信息排除**（连接回读 `apiKeyEchoed=false`、诊断摘录与回执 JSON 无 Key 明文、`qa` 全目录 59 个文件含 PNG/包字节扫描 0 Key 命中、临时含密测试数据根已物理删除）。
10. **[x]** `docs/local-agent-access/action-coverage.json` 3 条网关 note 已更新；主库只读 `npm run guard:agent-parity`（15:08 最终复核退出码 0：`237 IPC channels + 49 canvas actions` 与 `external ops 222` 动作分母审计通过、日志门禁通过）与 `npm run verify:agent-access`（222 operations / 34 active nodes，退出码 0）均通过（日志 `logs/main-gates-final.log`）；`docs/LOGGING_COVERAGE.md` 文末千问段已更新（含 `qianwen-receipt.test.ts` 9 项、`isProjectTaskOccupied` 对齐说明、本轮真 Key 诊断与脱敏核验及真实未测边界）；`docs/local-agent-access/README.md` 索引已收录本台账；`action-coverage.json` 3 条 note 明确千问为原生独立 `protocol='qianwen'` 后端且三入口同源。
11. **[ ] 未勾满（绝不把中断/未跑写成通过）**：**已落地的定向门禁全部真实退出码 0**（见下表）；但——
    - 根目录完整 `npm run verify`（`node scripts/run-verification.cjs`，含 43 个桌面 Electron 专项脚本与全量检查）**从未运行**。
    - 全量 Vitest（597 个测试文件）后台运行（`--maxWorkers=1`，日志原名 `qw-full-vitest.log`，在 `%TEMP%`）在约第 545 个文件（最后完成文件 `test/flow-matrix-media.test.ts`，时间 13:47:57）处被本任务紧接着执行的 `npm run build:production` 并发打断，任务最终 `exit code -1`，**从未全量跑完**。
    - 该中断运行中出现的 16 个失败文件已做干净环境归因复跑（全新隔离 `CANVAS_DATA_DIR`，`--maxWorkers=1` 串行，日志 `logs/qw-clean14-vitest.log`）：其中 2 个（`node-ui-decisions`、`provider-preset-modality`）中的本任务失配已修复转绿（`node-ui-decisions` 仍剩 1 条 HEAD 自身图片画幅断言失败）；其余 14 个文件在干净隔离库复跑后 **7 个文件全数转绿（54 条用例全过）**，证明那 7 个原失败纯由并行会话桌面把默认库升到 schema v54（沙箱 HEAD 为 v53）造成的 `数据库版本 v54 高于当前应用支持的 v53` 环境污染；剩余 **7 个文件 11 条失败经逐一核对与本任务零代码交集**（见下方清单）。

### 非千问责任的剩余失败归因（供复核，未篡改测试或代码放行）

1. `test/node-ui-decisions.test.ts:908`（1 条）：断言网关包含字面 `providerOptions.aspectRatio = input.config.aspectRatio`，而 HEAD `src/main/gateway/audio.ts` 实际代码为 `providerOptions.aspectRatio = ratio`（图片画幅逻辑）；本任务对 `audio.ts` 的 diff 只有 4 个语音 hunk（`@@ -29`、`@@ -42`、`@@ -161`、`@@ -185` 附近），与第 908 行图片断言零交集。
2. `test/node-scrollbars.test.ts`（1 条）：期望 `scrollbars.css` 含 `*:not(.library-resource-browser) {`，HEAD 文件为 `* {`；`git diff --name-only HEAD -- scrollbars.css` 为空。
3. `test/r09-soak-runner.test.ts`（5 条）：子进程 worker 报 `R09_RUN_FAILED`（部分断言期望 `R09_INTERRUPTED`）；`git diff HEAD` 对 `run-r09-soak.cjs`、测试文件、`c4-combined-worker.ts`、`src/main/gateway/video.ts` 均为空，worker 依赖链不含千问模块。已确认零改动事实与表层错误码，未编造 worker 内部深层根因。
4. `test/video-transform-real-media.test.ts`（1 条）与 `test/local-agent-models-env-access.test.ts`（1 条）：均测「缺 `audio-separator` 可执行文件时的提示」，但本机已存在 Python 启动器而缺 Python 依赖，实际抛 `ModuleNotFoundError: No module named 'soundfile'`（本机 Python 环境既有问题）；本任务 `tts-transform.ts` 仅改千问分支，未触碰人声分离。
5. 三个商业授权测试（`commercial-policy-journal.test.ts:246`、`commercial-release-integrity.test.ts:379`、`commercial-issuer-l2-strict-profile-independent.test.ts:65`，各 1 条）：调用真实 operator CLI 子进程后 `JSON.parse(stdout)` 报 `SyntaxError: Expected ',' or ']' after array element in JSON at position 5 (line 1 column 6)`；本任务 `git diff` 不含任何 commercial 源码或测试文件。

### 测试命令、环境、版本、退出码和证据路径

环境：Windows 本地机（当前环境 ID 尾号 `...8842`），PowerShell 7.6.4，Node v22.23.2（官方 runner 经 Electron/Node 启动 Vitest），Electron 生产构建位于沙箱 `D:\qw-verify-sandbox\out`：第 11 轮 E2E（下表前段 `receipt.json` / `reopen-receipt.json` 行）加载的是去地域按钮前的构建；为验证去按钮改动，沙箱随后重新执行了 `npm run build:production` 并更新 `out/`（见下方 `ui-remove-*` 行），**第③层全部真 Key 验收与 `rk01`–`rk05` 截图加载的均为该去按钮最新生产构建**。持久证据根 `E = D:\software\free-creation\qa\qianwen-voice-parity-2026-12-31`（SHA256 全表见 `E\manifest.json`）。

| 层级 / 类别 | 命令（工作目录） | 退出码 | 结果摘要 | 持久证据 |
| --- | --- | --- | --- | --- |
| 生产构建（沙箱） | `npm run build:production`（`D:\qw-verify-sandbox`） | 0 | 20.79s 构建成功；`BUILD_ENTRY_CHECK { target: 'production', required: 6, qaEntries: 0 }` | `E\logs\qw-final-build.log`（E2E 前同一次生产构建原始日志原字节复制，未重跑构建；本轮第 11 轮 E2E 与冷启动重开验收加载的均为该次构建产物 `out/`） |
| 三入口铁律门禁（沙箱最新源码，写台账前复跑） | `npm run verify:agent-access` | 0 | `Agent access gate passed: 212 operations; 34 active nodes.` | `E\logs\gate-verify-agent-access.log`、`rerun-gate-exit-codes.json` |
| 铁律守卫（沙箱最新源码，复跑） | `npm run guard:agent-parity` | 0 | 契约、业务动作分母、日志三关全绿 | `E\logs\gate-guard-agent-parity.log` |
| 日志门禁（沙箱最新源码，复跑） | `npm run verify:logging` | 0 | `logging gate passed: 本批变更无日志旁路，新增网络路径均已接入诊断` | `E\logs\gate-verify-logging.log` |
| 主工作区只读门禁（合并并发切片后的真实主库工作树） | `npm run verify:agent-access`（`D:\software\free-creation`，只读无 `--write`） | 0 | `Agent access gate passed: 219 operations; 34 active nodes.`（主库 `contracts.json` 已含 `protocol` 枚举 `'qianwen'` 与最新受保护源码哈希） | `E\logs\main-workspace-readonly-verify-agent-access.log` |
| 主工作区只读铁律守卫 | `npm run guard:agent-parity`（主库，只读） | 0 | 契约与受保护源码、237 IPC + 49 canvas 动作分母、日志门禁三关全绿（219 ops / 34 nodes） | `E\logs\main-workspace-readonly-guard-agent-parity.log` |
| 主工作区只读类型检查 | `npm run typecheck:node`（主库，只读） | 0 | `tsc --noEmit` 通过（含并发切片与本任务源码的合并工作树） | `E\logs\main-workspace-typecheck-node.log` |
| 类型检查（沙箱） | `npm run typecheck:node` / `typecheck:web` / `typecheck:model` | 0 / 0 / 0 | 三套 tsconfig 均无错误 | `E\logs\typecheck-{node,web,model}.log`、`rerun-gate-exit-codes.json` |
| ESLint（改动文件） | `npx eslint <8 个本段核心改动源文件> --quiet`（沙箱，复跑） | 0 | 0 error 0 warning（输出 0 字节）；其余前端/测试改动文件此前 `eslint` 亦退出码 0 | `E\logs\eslint-changed-files.log` |
| 模型包测试 | `npm run test:model`（沙箱最新源码复跑） | 0 | 1 文件 6/6 通过 | `E\logs\npm-run-test-model.log` |
| 节点/契约/连接矩阵契约测试 | `node scripts/run-vitest.cjs run test/node-compliance.test.ts test/node-contract-snapshot.test.ts test/connection-matrix.test.ts --maxWorkers=2 --minWorkers=1 --no-color`（沙箱，隔离全新 `CANVAS_DATA_DIR`） | 0 | `Test Files 3 passed (3)`、`Tests 337 passed (337)` | `E\logs\qw-test-contract.log` |
| 修复后定向回归（官方 runner，隔离 `CANVAS_DATA_DIR`） | `run-vitest.cjs run <目标测试文件集> --maxWorkers=2 --minWorkers=1`（沙箱） | 非 0（1 个 HEAD 失败） | 实际执行 13 文件：`12 passed / 1 failed`；用例 `218 passed / 1 failed (219)`。其中千问新建 6 文件 53/53 全过；`local-agent-audio-family-gating`(9)、`paid-family-wiring`(16)、`provider-preset-modality`(8)、`node-contracts-export`(2)、`node-compliance`(5)、`project-state-repair`(17) 全过；唯一失败为上述 HEAD `node-ui-decisions:908`。注：执行数组中列入的第 14 个路径 `test/external-run-ledger-wiring.test.ts`（并行会话文件）未出现在本轮 Vitest 执行清单，**不声称本轮已跑过它** | `E\logs\qw-fix-regression-vitest.log` |
| 早期千问定向单测 | 官方 runner 8 目标文件（`%TEMP%\qw-targeted-vitest-official.log`） | 0（当时） | 当时 75/75 通过（其中 `qianwen-receipt` 当时为 6 项；后续扩为 9 项后以 `qw-fix-regression-vitest.log` 9/9 为准） | 以 `qw-fix-regression-vitest.log` 最新口径为准 |
| 受污染失败集干净环境复跑 | `run-vitest.cjs run <14 文件> --maxWorkers=1 --minWorkers=1 --no-color`（沙箱，全新隔离 v53 `CANVAS_DATA_DIR`） | 1 | 7 文件全过（54 用例）+ 7 文件 11 败（全部归因 HEAD/本机环境，见上） | `E\logs\qw-clean14-vitest.log` |
| 规范日历新鲜度 | `npm run verify:specs`（沙箱） | 1 | 失败项全部为 HEAD 既有规范文档距上次验证超过 14 天的日历提示（2026-12-13/14/16 相对今日 2026-12-31），未篡改文档日期放行 | `E\logs\qw-verify-specs.log` |
| 契约精确叶子 diff | `node %TEMP%\contract-leaf-diff.cjs`（沙箱目录执行） | 0 | HEAD 212→212 操作、34→34 节点；14 处枚举下标位移 diff（`qianwen` 插入下标 5） | `E\logs\contract-leaf-diff.json`、`E\scripts\contract-leaf-diff.cjs` |
| **第②层真实桌面 E2E（第 11 轮）** | `node %TEMP%\qianwen-real-e2e.cjs`（加载沙箱最新 `out/`，自带隔离 `CANVAS_DATA_DIR`、真实 CLI/MCP 子进程、`run-11` 独立证据） | **0**（`REAL_E2E_EXIT=0`，输出 `ALL_REAL_E2E_CHECKS_PASSED`，`CLEANUP_DONE dataDirRemoved=true`） | `receipt.json`：`status='passed'`，**30/30** checks 通过；5 张截图对应第 11 轮（前 4 张） | `E\receipt.json`、`E\logs\qw-real-e2e.log`、`E\01~04-*.png`、`E\scripts\qianwen-real-e2e.cjs` |
| **第②层持久化冷启动重开验收** | `node %TEMP%\qianwen-reopen-check.cjs`（生成器 `gen-reopen-script.cjs`；复用同一生产构建 `out/`） | **0**（`REOPEN_EXIT=0`，输出 `ALL_REOPEN_CHECKS_PASSED`） | `reopen-receipt.json`：`status='passed'`，**6/6** checks 通过（PID 36592 关闭后新 PID + 全新 Chromium profile 冷启动） | `E\reopen-receipt.json`、`E\logs\qw-reopen-check.log`、`E\05-qianwen-after-cold-reopen.png`、`E\scripts\qianwen-reopen-check.cjs`、`gen-reopen-script.cjs` |

| **去按钮后：ESLint 与类型检查（沙箱）** | `npx eslint src/renderer/src/gateway/ModelCatalogEditor.tsx` 及 `typecheck:web` / `typecheck:node`（`D:\qw-verify-sandbox`） | 0 / 0 / 0 | 全部退出码 0 | `E\logs\ui-remove-eslint.log`、`ui-remove-typecheck-web.log`、`ui-remove-typecheck-node.log` |
| **去按钮后：模型目录 UI 测试** | 模型目录相关 Vitest（沙箱，隔离 `CANVAS_DATA_DIR`） | 0 | 17/17 通过 | `E\logs\ui-remove-model-catalog-ui-vitest.log` |
| **去按钮后：最新生产构建** | `npm run build:production`（沙箱） | 0 | 重新产出 `out/`，供全部真 Key 验收与 `rk01`–`rk05` 加载 | `E\logs\ui-remove-build-production.log` |
| **去按钮后：沙箱三门禁** | `npm run verify:agent-access`、`guard:agent-parity`、`verify:logging`（沙箱） | 0 / 0 / 0 | 沙箱切片 212 ops / 34 nodes，门禁全过 | `E\logs\ui-remove-gate-verify-agent-access.log`、`ui-remove-gate-guard-agent-parity.log`、`ui-remove-gate-verify-logging.log` |
| **主工作区最终只读门禁（15:08:11）** | `npm run verify:agent-access` 与 `npm run guard:agent-parity`（主库，只读无 `--write`） | 0 / 0 | `222 operations; 34 active nodes`、`237 IPC channels + 49 canvas actions; external ops 222`、日志门禁全过（注：14:14–14:53 因并行会话改源码未刷新契约快照曾出现短暂 `Generated contract is stale` 红窗，本任务未替并行会话写快照，15:08 已双双恢复 0） | `E\logs\main-gates-final.log` |
| **第③层真 Key 付费全链路验收（汇总回执）** | 分段断点脚本经公共 MCP stdio / CLI 子进程与真实 GUI 在隔离数据根执行，Phase 5 冷重开、Phase 6 全新库导入收口 | 全部收口段 **0** | `realkey-receipt.json` `status='passed'`、**30/30 checks** 通过（中间各阶段曾因自动化取景、文件后缀 `.zip` 校验或「先关桌面再调 `project.import` 得 `APP_NOT_RUNNING`」中断续跑，修复后仅增量推进未通过步骤，最终检查项全部为真实通过记录；无节点重跑造成重复扣费之外的额外验收副作用——第 4 轮早期因中途重跑多建了 1 个设计音色 `vd69bd4c...`，已如实列入保留音色清单） | `E\realkey-receipt.json`、`E\logs\realkey-stage1-e2e.log`、`E\logs\realkey-phase6-final.log`、`E\realkey-diagnostics-extract.jsonl` |
| **第③层导出包与跨库导入样本** | `project.export` → 全新空库真实桌面运行中 `project.import` → `project.open` | 通过（含于 30 checks） | `.canvasbundle` 1,184,366 B，ZIP 9 条目，包内与两库扫描 0 Key；导入新库 9 节点 / 2 边 / 5 媒体全命中、新库连接数 0 | `E\qianwen-realkey-export-sample.canvasbundle`、`E\realkey-receipt.json` `details.importRoundTrip` |
| **第③层当前去按钮 UI 截图** | 真实 Electron 桌面 CDP 截图（`rk01`–`rk05`） | — | `rk01` 无地域按钮/自动北京 URL；`rk02` 三项已验证；`rk03`（含 `-vd`/`-tts`）五节点真实配置与千问卡片；`rk04` 冷重开后卡片与音频播放器恢复；`rk05` 导入全新空库后参数/媒体恢复且新库 0 连接凭据提示 | `E\rk01-*.png`、`E\rk02-*.png`、`E\rk03-*.png`、`E\rk04-real-after-cold-reopen.png`、`E\rk05-imported-in-fresh-library.png` |

第 11 轮 `receipt.json` 的 30 条 `checks` 分组明细（全部实测通过）：
- 隔离与契约（3 条）：隔离真实 Electron 生产构建启动；MCP stdio 握手成功且工具目录含千问模型/画布/执行工具；CLI `capability.list` / `node.type.list` 正常且三节点契约版本不变。
- 模型目录与连接（4 条）：preload `saveConnection`/`saveDefinition`（`protocol=qianwen`）成功；GUI `ModelCatalogEditor` 显示「千问 AI 平台（语音）」、默认北京 URL 与地域提示且北京/新加坡按钮真实切换 URL（**注意：此为去按钮前旧构建第 11 轮历史记录；当前 UI 已按要求移除两按钮与地域提示行，见上方 `ui-remove-*` 行与 `rk01` 截图**）；GUI「＋ 添加」→「千问官方型号预设」选 `qwen-audio-3.1-tts-plus` 自动勾选 3 项千问语音能力；MCP `model.connection.save` 写入 `protocol=qianwen` 且密钥不回传。
- 模型验证门禁与真实 401 / 模拟通过（9 条）：缺 `confirmNetwork` / 缺 `confirmCost` 分别拒绝且未发验证请求；双确认后真实网络请求北京 `SpeechSynthesizer` 返回真实 HTTP 401 `Invalid API-key provided` 且回执脱敏（`requestId` `bd4af8e0-29d9-4cdf-ba3e-965ea77250a5`，`traceId` `trace-5ebeccbf-0692-47d2-85a2-9f84412b30ce`）；未验证模型 `model.binding.save` 返回 `MODEL_NOT_VERIFIED`；GUI 分别点击「语音合成」「音色设计」「语音克隆」验证并在真实确认弹窗点击后写入 `model_validations`；验证后自动 `delete_voice` 清理临时音色（实测 `delete_voice` 调用 ≥ 2 次）；验证通过后外部 CLI `model.binding.save` 成功绑定三项能力；GUI 正常关闭模型供应商弹窗。
- 三节点画布与 GUI 执行（9 条）：MCP `graph_patch` 创建三节点并建立 `out-json → in-voice` 连线；GUI `voice-design` 非法前缀禁用运行与千问预览语种提示；平台往返 `previewText` 规范到 15–200 字（实测 29 字）并由外部 `node.get` 同源读到；GUI `tts` 千问计费/配额/1 年清理文案正确且 MiniMax 专属参数与文本校验隐藏；三节点千问参数与下拉渲染（截图 03）；GUI 点击「设计音色」卡片真实渲染音色 ID 并核对 `customization` 请求体（`target_model` 正确、`prefix` 合规、`preview_text` 15–200 字）；GUI 上传 6 秒参考 WAV + 点击「克隆音色」显示复刻音色 ID，核对 `create_voice(Data URI)` → `query_voice` 状态确认、`out-json` 仅音色档案不额外合成且不删用户音色；外部 CLI `node.execute` 跑 `speech` 消费上游音色档案 → `completed` → OSS 下载无 `Authorization` → 画布出现音频播放器（`taskId` `run-myb5davs-244f1ec7`）。
- 回执防重放与人工核对闭环（4 条）：见上方第 8 项详述（4xx 释放、5xx 保留、保留原任务拦截、确认未受理删行仍 0 POST、再执行 1 POST 成功）。

### 真实客户端与安装包验证；收费供应商是否使用、真实远端未验收范围

- **真实客户端**：全部真 Key 验收均在真实 Windows 桌面 Electron（去按钮最新生产构建 `out/main/index.js`）窗口执行，并配合独立拉起的真实 CLI 子进程与真实 MCP stdio 客户端；当前 UI 真 Key 截图 `rk01`–`rk05` 已逐张肉眼复核。**未生成或安装 NSIS/安装包发行版**，启动使用源码构建官方 `CANVAS_LICENSE_DEV_BYPASS=1` 跳过 TPM 授权门，不能宣称为「安装包验收通过」。
- **收费供应商是否使用**：第③层**使用了用户提供的真实收费千问 API Key 在北京公网原生端点（`cn-beijing.maas.qianwenaiapi.com/api/v1`）完成了真实鉴权、真实音色创建与真实计费合成**（全程 0 mock）：
  - `model.validate` 三项验证真实返回 `verified`；验证器自建临时音色均经真实 `delete_voice`（HTTP 2xx）自动回收，不占用户 1000 配额。
  - 用户画布节点真实创建了 2 个本轮主用自定义音色（设计 `...vd0b7cad...`、复刻 `...cse40c23...`）并合成多段非静音配音；早期第 4 轮因中途画布重跑额外设计了 1 个音色 `...vd69bd4c...`——**这 3 个用户音色按「不删用户资产」原则保留在用户千问账号上**（`query_voice` 状态 `OK`），完整 ID 清单见 `qa/.../SUMMARY.md` §2 与交付说明，用户可自行在控制台删除；合成调用按平台规则产生按量计费（建音色本身免费）。
  - 第②层的旧截图 `01`–`05` 与 `receipt.json` 则严格属于「假 Key 401 直连 + 受控模拟上游」层（截图 02 的验证通过是模拟响应、截图中仍带已删除的地域按钮），**不作为当前 UI 或真 Key 付费证据**，仅保留作内部业务闭环追溯。

## 6. 交付与例外

- **已实现**：
  1. 三节点（`speech` cv4、`tts` cv4、`voice-design` cv1）原生千问后端（`protocol='qianwen'`），含北京默认 Base 与可自定义 `Base URL`、参数域隔离、预设目录、系统音色与 `cosyvoice-v3.5-plus` 无系统音色处理、`in-voice` 跨供应商/跨连接/跨 `target_model` 前置拦截。
  2. 模型目录 UI 按用户要求**移除「北京默认地址」「新加坡地址」两个地域切换按钮与地域提示行**：选 `qianwen` 协议自动填入北京默认地址（`QIANWEN_DEFAULT_BASE_URL`），`Base URL` 输入框保留可手动编辑；后端对非北京自定义 URL 仍支持合成/复刻、音色设计仍预检 `unsupported`。
  3. GUI / CLI / MCP 三入口共享同一 executor 与同一模型验证器，无 React 私有调用；统一模型目录按 `speech.synthesize` / `voice.design` / `voice.clone` 三项 operation 验证与绑定。
  4. 同步生成回执防重放（4xx 释放、5xx/超时 unknown 保留、`PROVIDER_DRIFTED` 防护、绝不伪造 `accepted`）与「外部 `node.execute` 同 GUI 一样到达主进程原生人工核对弹窗」的占用语义对齐。
  5. 连接 Key 不回显、回执 `message` 脱敏、诊断事件接入与 `LOGGING_COVERAGE.md` 覆盖登记。
- **已验证**：
  - 第①层工程验证：去按钮后沙箱 `typecheck:web`/`typecheck:node`/`eslint`/UI Vitest（17/17）/三项门禁/生产构建全 0（`logs/ui-remove-*`）；`test:model` 6/6、`test:contract` 337/337、定向回归 218/219（唯一失败为 HEAD 图片断言）；主库交付前 15:08 只读 `verify:agent-access` 与 `guard:agent-parity` 双双退出码 0（`logs/main-gates-final.log`）。
  - 第②层真实桌面 + 真实外部 CLI/MCP + 假 Key 401 / 受控上游层：第 11 轮 30/30 检查通过 + 旧受控层独立冷启动重开 6/6（去按钮前 UI 历史层，不作当前按钮 UI 证据）。
  - **第③层真 Key 付费层（`qwen-audio-3.0-tts-flash`，当前去按钮生产构建，0 mock）**：**30/30 检查全部通过**（`realkey-receipt.json` `status='passed'`）——三项模型验证 `verified` 且临时验证音色全部 `delete_voice` 清理、三项绑定并跨进程持久；画布系统音色合成（14.86s/48kHz 非静音）、`voice-design` 出设计音色与 6.78s 试听、`tts` GUI 真实文件上传与克隆出复刻音色、`spDesign` 接设计音色合成且同幂等键重放 0 新增副作用、`spClone` **GUI 点击「合成语音」**合成成功（5 段音频浏览器可解码非静音且 SHA256 互不相同）；`query_voice` 确认 2 个本轮音色 `OK` 未误删；`.canvasbundle` 导出 1,184,366 B、5 媒体齐全、三种编码 Key 扫描全 0；完全冷启动重开后 `voice_id`/音频 SHA256/播放器/GUI 卡片全恢复且三项验证与无按钮 UI 保持；导出包导入全新空数据目录（新库运行真实桌面）`project.import` `committed=true`、9 节点/5 媒体哈希全命中、新库 `project.open` GUI 渲染原 `voice_id`、新库连接数保持 0（凭据不随包走）且新库全目录扫描 0 Key；临时测试数据根已全部物理删除。
- **未支持**（本包明确范围外）：
  - 千问实时语音（`qwen-audio-4-live`、`*-realtime-*`、Omni）模型接入非实时三节点。
  - 非华北 2（北京）地域的音色设计（`voice.design` 平台侧仅支持北京，预检明确返回 `unsupported` 并提示地域）。
  - 网页版千问 Cookie（`qianwen-web`）与原生千问连接混用（独立 `protocol`，不混通道）；千问节点音色档案直接用于 MiniMax/火山合成或跨千问连接/跨 `target_model` 混用（前置拒绝并给出中文原因）。
  - `tts` 复刻节点直接产出音频（保持契约 `out-json` 音色档案职责，合成由 `speech` 节点完成）。
- **未验证**（必须向用户明示，不得当作已完成）：
  1. **其它预设型号的真 Key 权限与行为**：真 Key 仅实测了 `qwen-audio-3.0-tts-flash`（本账号可用且三能力验证通过）；`3.1-tts-plus/flash`、`3.0-tts-plus`、`4-tts`、`cosyvoice-v3.5-plus` 预设仍按官方文档能力矩阵配置，未用真 Key 逐个验证账号开通情况与返回字段差异；真实 `voice.design` / `query_voice` 遇到 `DEPLOYING` 长部署态的真 Key 分支未遇到（实测均直接返回 `OK`）。
  2. **真 Key 下的真实上游 5xx / 超时 / 限流 / 配额耗尽与人工核对弹窗**：未在真 Key 下人为制造真实 5xx 或限流去触发 `TASK_OUTCOME_UNKNOWN` 与原生弹窗（该机制已在受控模拟层 4xx/5xx 闭环与 `qianwen-receipt.test.ts` 充分验证）；真 Key 下验证的是成功路径的**同幂等键重放 0 新增音频/媒体 ID**（该次外部 `node.execute` 命令层返回 `state='failed'` 的具体内部 `error.code` 未单独落盘记录，不编造错误码）。真 Key 下跨供应商/跨连接/跨 `target_model` 混用负例与新加坡非北京连接负例也未另建连接实测（避免改动已验证连接 Base URL 清空验证记录；相关前置拦截有单测）。
  3. **安装包发行版与多桌面窗口人工并发**：NSIS/安装包打包安装、TPM 正式授权门、`node_modules` 生产依赖裁剪打包后的运行，以及两个桌面窗口同时人工编辑同一画布千问节点的交互冲突。
  4. **根 `npm run verify` 与全量 Vitest 完整通过**：根 `verify` 未跑；全量 Vitest 中途被打断（退出码 -1），且干净环境下仍有 7 个与本任务无关的 HEAD/本机环境失败文件（见 §5 归因）。
  5. **日志写入故障注入专项测试**：未对千问路径单独注入「logger 拒写抛错」用例（沿用公共底座隔离行为，`verify:logging` 门禁已过）。
- **新增或缩小的覆盖边界、兼容说明与迁移方式**：对老用户**零迁移成本**——默认后端仍是 MiniMax，旧项目无 `backend: 'qianwen'` 时配置解析与默认音色逻辑不变；想用千问的用户在「模型设置 / 模型供应商」新建连接选「千问 AI 平台（语音）」（现在会自动填入北京 Base URL、不再有地域切换按钮，特殊情况下仍可手动改 Base URL；填入北京地域 API Key）→ 添加官方型号预设（建议先用 `qwen-audio-3.0-tts-flash`）→ 完成三项验证 → 绑定能力，画布三节点即可选千问或连线使用千问音色档案。跨库导入含千问节点的项目包不会带入原库连接凭据，接收方需在自己的库中添加并验证千问连接（同账号/同地域同模型下已克隆/设计的 `voice_id` 可直接复用）。
- **历史例外、责任模块、截止阶段、替代方式和退出条件**：本包未申请任何铁律例外（未使用「planned 发布」或豁免清单）。上述未验证项属于明确的证据边界，而非铁律豁免：责任模块为千问网关/验证/执行三入口；后续如需扩大验收口径，按下述可选深化清单补齐。
- **后续可选深化验收清单（非本轮阻塞项，按需执行）**：
  - 若产品决定主推除 `qwen-audio-3.0-tts-flash` 外的付费型号（如 `qwen-audio-3.1-tts-plus` 或 `cosyvoice-v3.5-plus`）：在用户开通对应权限后用真 Key 各跑一次三项 `model.validate` 与一次端到端合成/建音色，特别核对 `cosyvoice-v3.5-plus` 无系统音色（必须传 `voiceId` 或连 `in-voice`）的真实路径。
  - 如需覆盖非北京合成/复刻：新建独立连接（不改动已验证的北京连接 Base URL）手动填新加坡 Base URL 与对应地域 Key，验证合成/复刻可用且 `voice.design` 预检返回 `unsupported`。
  - 若需对外宣称「安装包/完整 `verify` 通过」：在无并发会话干扰时打 NSIS 安装包并在干净环境安装验收（关闭 `CANVAS_LICENSE_DEV_BYPASS` 走正式授权），并以隔离数据根跑完未中断的全量 Vitest 与根 `npm run verify`（需先由对应负责人确认并处理 §5 已列出的 7 个 HEAD/本机环境既有失败项，不得用跳过或改断言掩盖）。
  - 保留 `qa/qianwen-voice-parity-2026-12-31/scripts/qianwen-realkey-*.cjs` 仅为断点脚本证据快照（依赖特定中间文件且会真实建音色/扣费），后续重测应编写干净隔离脚本并控制音色配额消耗。
