# 千问语音三能力接入与去地域按钮：独立验收交接手册（2026-12-31）

> **本文档用途**：交给一位**未参与开发**的独立 Agent 对本包开发内容进行源码审查、离线门禁复跑与真实环境（真实桌面 GUI / 真实千问平台 / 真实 CLI / MCP）独立验收。
> **纪律**：你是验收方，不是开发方。**只读检查、不改源码、不 `git commit`、不在主工作区执行任何 `--write` 刷新脚本、不替并行会话改生成文件**。发现问题如实记 `FAIL`/`BLOCKED` 并附复现步骤与证据，不要顺手改代码让它变绿。
> **密钥红线**：本文档**不含任何真实 API Key**。绝不在脚本、回执、截图、日志、Git 或最终汇报中写出千问 API Key 明文。

---

## 1. 验收对象、提交坐标与并行环境说明

### 1.1 精确提交坐标

| 项 | 值 |
| --- | --- |
| 仓库（本机路径） | `D:\software\free-creation`（分支 `main`） |
| 基线父提交（开发前 HEAD） | `3b5ebfe483b8303a5d710ca284868a4f204d9e97` |
| **代码交付提交（Commit A，验收主对象）** | **`5e254c83aca2d73fe1af1c32b48d525b122b6088`**（commit message：`feat(voice): 接入千问原生语音三能力并精简模型目录地域入口`） |
| Commit A tree | `d337038d4c7a03cce23374a83f5d484d79d4efae` |
| 文档提交（Commit B，紧接 Commit A 之上） | 仅新增本文档 `83`（`docs(qianwen): 新增千问语音三能力独立验收手册与交接备注`）；`git rev-parse HEAD:src` 与 Commit A 的 `src` 树哈希完全相同 |
| 变更规模（Commit A） | 51 个文件（41 个既有文件修改 + 10 个新文件：3 个源码、6 个测试、1 份台账 `79`），`+4603 / -220` |

先执行核对：

```powershell
Set-Location 'D:\software\free-creation'
git rev-parse HEAD
git log -2 --stat
git show --stat 5e254c83aca2d73fe1af1c32b48d525b122b6088
```

### 1.2 并行会话未提交改动说明（非常重要）

当前主工作区还有**其他并行 Agent 正在开发的未提交内容**，与本包无关，包括但不限于：`custom-http` 图片模型（台账 `80`）、项目创作档案与 Run 恢复/续跑（台账 `78`、`81`、`82`）、`flow-agents-ops.ts`、`run-recover*` 等。因此你会看到：

- **主工作区磁盘**的 `contracts.json` 含并行会话操作（约 **222 ops**，`237 IPC channels + 49 canvas actions`），部分共享源文件（如 `ModelCatalogEditor.tsx`、`audio.ts`）同时含并行改动（例如 `custom-http` 分支）。这是正常的，不是本包混入。
- **Commit A 本身的提交树**是纯千问切片（`212 operations; 34 active nodes`，`232 IPC channels + 49 canvas actions`），不依赖任何并行未提交文件即可独立 typecheck、测试和生产构建。

**建议验收方式（两种视角都做，结论分开写）**：
1. **独立干净提交视角（验证本包自足性）**：从 Commit A 创建临时 detached worktree 验收（§3.1 给出完整安全命令）。Commit A 内门禁应为 `212 ops`。
2. **主工作区合并视角（验证用户当前实际使用环境）**：在主工作区 `D:\software\free-creation` 只读跑门禁并做真实 GUI 验收；主工作区 `contracts.json` 为 `222 ops`，若并行会话正处于「改源码未刷新快照」窗口导致 `verify:agent-access` 报 `Generated contract is stale`，须先用 `git diff` 确认过期项属于并行文件而非千问字段，如实记录并稍后复跑，**不要替并行会话执行 `--write`**。

### 1.3 环境与进程安全

- 本机为 Windows，Shell 为 PowerShell 7（**不要用 Bash 语法**），Node 在 PATH 中，Git 在 PATH 中。
- 主工作区 `node_modules` 与 `packages/model-contracts/node_modules`、`packages/model-runtime/node_modules` 已安装完整。
- **严禁关闭或干预用户的正式桌面窗口或其他并行会话窗口**（标题通常为「无限画布创作平台」，进程命令行不带你的测试目录）。验收桌面必须用独立 `--user-data-dir`、独立 `CANVAS_DATA_DIR`，并把窗口标题改为 `[TEST] ...` 便于识别；只结束自己启动的测试进程。
- 每次跑 Vitest 或启动测试桌面都必须设置独立的 `CANVAS_DATA_DIR`（位于 `%TEMP%` 下的新目录），跑完删除。**绝不要把测试指向用户默认数据库目录**。

---

## 2. 本包开发内容全景与代码审查要点

### 2.1 交付了什么（产品视角）

1. **模型目录新增原生连接协议**：`protocol='qianwen'`（标签「千问 AI 平台（语音）」），与旧的 OpenAI 兼容 `'qwen'` 和网页 Cookie `'qianwen-web'` 分开，避免原生接口被发到 `/v1/audio/speech` 兼容端点。
2. **模型目录去掉地域切换按钮**（用户明确要求）：删除「北京默认地址」「新加坡地址」按钮与地域提示行；选 `qianwen` 协议自动预填北京默认 Base URL（`https://cn-beijing.maas.qianwenaiapi.com/api/v1`），保留可编辑的 `<input>`；手动改为非北京地址时后端能力规则不变。
3. **三个画布节点支持千问后端**（契约版本保持不变）：
   - 语音合成 `speech`（cv4）：系统音色或 `in-voice` 音色档案 → `out-audio`（`SpeechSynthesizer` 等原生端点）。
   - 音色复刻 `tts`（cv4）：`in-audio` 参考音频 → 仅 `out-json`（`voice.profile` 音色档案，**不额外合成音频**）。
   - 音色设计 `voice-design`（cv1）：音色描述 → `out-json`（音色档案）+ `out-audio`（直接落盘平台 `preview_audio` 试听，**不额外调合成接口**）。
4. **模型能力验证与绑定**：模型目录对 `speech.synthesize` / `voice.design` / `voice.clone` 三项统一走 `model.validate`（GUI 按钮与 CLI/MCP `model.validate` 共用 `validateQianwenCapability`），验证通过后可 `model.binding.save`。
5. **顺带修复外部 `node.execute` 被历史配音占位锁死的问题**：外部入口与 GUI 一样，能把非在飞的 `submitted` 残留行放行到主进程回执层与人工核对弹窗，不再永远报 `RESOURCE_BUSY`。

### 2.2 文件清单与职责地图

**本包新建源码（3 个）**
- `src/shared/qianwen-tts.ts`：Base URL、型号预设 `QIANWEN_MODEL_PRESETS`、参数域、地域能力判定（`qianwenSupportsSpeech/Clone/Design`、`qianwenKnownNonBeijingRegion`）、请求体构造函数、系统音色工具。
- `src/main/gateway/qianwen-voice.ts`：主进程 HTTP 执行、错误脱敏映射、`create_voice`/`query_voice`/`delete_voice` 轮询与封装、OSS 下载、`generateQianwenSpeechToAsset`（内部走 `withGenerationReceipt` 回执台账）。
- `src/main/model-host/qianwen-validation.ts`：`validateQianwenCapability`，三项验证及临时音色 `delete_voice` 清理。

**本包新建测试（6 个文件，53 个用例）**
- `test/qianwen-tts.test.ts`（14）、`test/qianwen-executors.test.ts`（11）、`test/qianwen-validation.test.ts`（9）、`test/qianwen-agent-parity.test.ts`（8）、`test/qianwen-receipt.test.ts`（9）、`test/qianwen-external-access.test.ts`（2）。

**本包修改的关键文件（Commit A 内）**
- 渲染层：`src/renderer/src/gateway/ModelCatalogEditor.tsx`、`src/renderer/src/nodes/specs/index.tsx`、`bodies/{speech,tts,voice-design}.tsx`。
- 执行器与参数：`src/shared/engine/executors/{speech,tts,voiceDesign}.ts`、`src/shared/agent-access/node-config-fields.ts`、`src/shared/agent-flow/{node-params,video-adapter}.ts`、`src/shared/{speech,tts,voice-design,node-schemas,provider-driver}.ts`、`src/shared/contracts/index.ts`、`src/shared/types/index.ts`、`src/shared/engine/speech-ports.ts`。
- 主进程网关/转换/验证/占用：`src/main/gateway/{audio,voice,providers.repo,generation-receipts}.ts`、`src/main/media/tts-transform.ts`、`src/main/ipc/{gateway,media}.ipc.ts`、`src/main/model-host/{http-validation-adapter,model-smoke}`（`model-smoke` 在 `src/main/`）、`src/main/agent-access/project-delete-ops.ts`。
- 契约与文档（Commit A 内）：`packages/model-contracts/src/index.ts`、`packages/model-runtime/src/runtime.ts`、`src/shared/agent-access/generated/node-contracts.generated.ts`、`docs/local-agent-access/{action-coverage.json,change-impact.json,generated/action-inventory.json,generated/contracts.json}`（由官方脚本生成，Commit A 内为 212 ops 干净快照）、`docs/LOGGING_COVERAGE.md`（千问段）、`docs/local-agent-access/README.md`（仅 79 链接）、`docs/local-agent-access/79-qianwen-voice-parity-2026-12-31.md`（完整交付台账，含 11 项模板自查与未勾边界）。

### 2.3 必查红线（源码审查 Checklist）

请逐条用 Read/Grep 核对，任何一条不成立即记 `FAIL`：

1. **按钮移除与自动预填（当前 UI）**
   - 在 `src/renderer/src/gateway/ModelCatalogEditor.tsx` 中全文搜索字符串 `北京默认地址`、`新加坡地址` → **出现次数必须为 0**（注释中也没有出现按钮文案）。
   - `handleProtocolChange`（或协议切换函数）`next === 'qianwen'` 分支必须执行 `setBaseUrl(QIANWEN_DEFAULT_BASE_URL)`（且有新增备注注释说明去地域按钮决策）。
   - 千问协议下 Base URL 是普通 `<input className="gw-input" ...>`（`type` 不是 disabled 下拉且未 `disabled={true}`），`placeholder` 为北京默认 URL。
2. **端口与 `contractVersion` 不变**
   - `speech` 仍 cv4（IN `in-text`/`in-voice`，OUT `out-audio`）；`tts` 仍 cv4（IN `in-audio`，OUT 仅 `out-json`）；`voice-design` 仍 cv1（IN `in-text`，OUT `out-json` + `out-audio`）。
   - `contracts.json`（在 Commit A 内）相对父提交仅 `protocol` 枚举加性插入 `'qianwen'`，无操作删除、`operationVersion` 变更。
3. **千问 HTTP 安全约定**（查 `src/main/gateway/qianwen-voice.ts` 与 `src/shared/qianwen-tts.ts`）
   - 请求走带鉴权/禁自动重定向的封装（`fetchUpstream`）；非流式请求**绝不携带** `X-DashScope-SSE` 请求头。
   - 下载 `output.audio.url`（OSS 签名 URL）**绝不携带 `Authorization` 头**（防签名 URL 凭据外泄/认证冲突）。
   - 音色创建类超时/网络错误的文案提示「先核对音色列表」，**绝不自动重放建音色 POST**。
4. **用户音色与临时音色分离**
   - 用户节点（`tts` 复刻、`voice-design` 设计）代码路径中**绝不调用 `delete_voice`**；只有 `qianwen-validation.ts` 验证器清理自己刚创建的临时 `voice_id`。
   - 验证器清理失败文案不得把原始临时 `voice_id` 或未脱敏 Key 直接拼进公开 `message`（查 `qianwen-validation.ts`）。
5. **音色档案跨域防混用（前置本地拦截，零网络调用）**
   - `src/shared/engine/executors/speech.ts` 中 `in-voice` 对千问音色档案校验：`provider` 非 `qianwen`、`provider_id`（连接 ID）与当前连接不一致、`target_model`（或 `targetModel`）与当前合成 `modelId` 不一致 → 返回明确中文失败原因，在发请求前结束。
   - `tts` 参考音频约束（WAV/MP3/M4A、≤10MB、5–60s、采样率 ≥16kHz）与 `voiceId` 前缀（1–10 位字母数字）在配置解析/外部 `node-config-fields.ts` 有校验。
6. **非北京地域音色设计预检**
   - `qianwen-tts.ts` / `qianwen-validation.ts`：非华北 2（北京）Base URL 执行 `voice.design` 预检返回 `status: 'unsupported'`，**不发 `model.request.started` 网络请求**（对单测中已有覆盖，可跑测试验证）。
7. **React 不直连模型、Key 不回显**
   - `src/renderer/src/nodes/specs/bodies/{speech,tts,voice-design}.tsx` 中不得出现绕过 executor 直接 `fetch` 千问域名的代码（卡片只走公共运行入口）。
   - `listConnections` / `model.connection.save` 返回不回传明文 `apiKey`（GUI 密码框占位「留空以保留已保存的密钥」）。
8. **占用对齐未放松并发安全**（查 `src/main/agent-access/project-delete-ops.ts` L20–32）
   - 注释明确说明只把本进程 `isGenerationReceiptTaskActive(row.id)` 的 `speech.synthesize` `submitted` 占位算作占用；原有 `running`、视频 `submitted`、`external_runs` `accepted`、flow 占用、`isGuiRunBusy` 逻辑均未被删除（可用 `git show 5e254c83 -- src/main/agent-access/project-delete-ops.ts` 审 diff）。
9. **日志与脱敏**
   - `docs/LOGGING_COVERAGE.md` 末尾有「千问 AI 平台语音合成、音色设计与音色复刻（2026-12-31）」完整小节；`qianwen-validation.ts` 覆盖 `model.request.started/completed/failed`，`project-delete-ops.ts` 改动不重复记业务终态。

### 2.4 可快速执行的只读审查命令

```powershell
Set-Location 'D:\software\free-creation'
# 1. Commit A 相对父提交的变更清单（应只有本包 51 个文件）
git diff --name-status 3b5ebfe4 5e254c83aca2d73fe1af1c32b48d525b122b6088

# 2. Commit A 内 ModelCatalogEditor 千问相关改动（Commit 树内无并行 custom-http）
git show 5e254c83aca2d73fe1af1c32b48d525b122b6088:src/renderer/src/gateway/ModelCatalogEditor.tsx | Select-String -Pattern 'qianwen|Base URL' -Context 1,1

# 3. 确认 Commit A 内 ModelCatalogEditor 不含并行 custom-http、无地域按钮文案
git show 5e254c83aca2d73fe1af1c32b48d525b122b6088:src/renderer/src/gateway/ModelCatalogEditor.tsx | Select-String -Pattern 'custom-http|北京默认地址|新加坡地址'
# 预期：无输出
```

---

## 3. 第一层验收：独立提交切片离线门禁、测试与生产构建（不联网、不花钱）

> 这一层证明提交本身完整、不依赖并行 WIP。**必须在临时 worktree 做**，不要在主工作区执行 `--write` 或 `build:production`（避免和并行桌面争 `out/` 或污染用户数据）。

### 3.1 安全创建临时 worktree（用完安全清理）

```powershell
$base = '3b5ebfe483b8303a5d710ca284868a4f204d9e97'
$wt = Join-Path $env:TEMP ('qw-verify-agent-' + [Guid]::NewGuid().ToString('N').Substring(0,6))
git -C 'D:\software\free-creation' worktree add --detach $wt 5e254c83aca2d73fe1af1c32b48d525b122b6088
# 用 Junction 复用主库已装依赖（省安装时间，不修改主库 node_modules 内容）
New-Item -ItemType Junction -Path "$wt\node_modules" -Target 'D:\software\free-creation\node_modules' | Out-Null
New-Item -ItemType Junction -Path "$wt\packages\model-contracts\node_modules" -Target 'D:\software\free-creation\packages\model-contracts\node_modules' | Out-Null
New-Item -ItemType Junction -Path "$wt\packages\model-runtime\node_modules" -Target 'D:\software\free-creation\packages\model-runtime\node_modules' | Out-Null
Set-Location $wt
```

**清理时必须先用 .NET 非递归删除移除 3 个 Junction 链接本身（第二参数 `$false` 表示非递归，只删链接、绝不删主库目标目录；不依赖 `cmd`），再 `git worktree remove --force`**：

```powershell
[System.IO.Directory]::Delete("$wt\node_modules", $false)
[System.IO.Directory]::Delete("$wt\packages\model-contracts\node_modules", $false)
[System.IO.Directory]::Delete("$wt\packages\model-runtime\node_modules", $false)
Test-Path 'D:\software\free-creation\node_modules\typescript'   # 必须为 True！
Set-Location 'D:\software\free-creation'
git worktree remove --force $wt
git worktree prune
```

### 3.2 必须执行的命令与期望结果

在临时 worktree `$wt` 内依次执行：

```powershell
npm run verify:agent-access     # 期望退出码 0，输出 "Agent access gate passed: 212 operations; 34 active nodes."
npm run guard:agent-parity      # 期望退出码 0；含契约 212 ops、Business action audit（232 IPC + 49 canvas）、日志门禁三绿
npm run typecheck:node          # 期望退出码 0
npm run typecheck:web           # 期望退出码 0
npm run build:production        # 期望退出码 0，末尾出现 BUILD_ENTRY_CHECK { target: 'production', required: 6, qaEntries: 0 }
```

ESLint（本包核心改动文件，期望 0 error）：

```powershell
npx eslint src/shared/qianwen-tts.ts src/main/gateway/qianwen-voice.ts src/main/model-host/qianwen-validation.ts `
  src/renderer/src/gateway/ModelCatalogEditor.tsx src/renderer/src/nodes/specs/bodies/speech.tsx `
  src/renderer/src/nodes/specs/bodies/tts.tsx src/renderer/src/nodes/specs/bodies/voice-design.tsx `
  src/shared/engine/executors/speech.ts src/shared/engine/executors/tts.ts src/shared/engine/executors/voiceDesign.ts `
  src/main/gateway/audio.ts src/main/gateway/voice.ts src/main/gateway/providers.repo.ts src/main/gateway/generation-receipts.ts `
  src/main/media/tts-transform.ts src/main/agent-access/project-delete-ops.ts --quiet
```

定向 Vitest（必须设独立 `CANVAS_DATA_DIR`）：

```powershell
$testDir = Join-Path $env:TEMP ('qw-vitest-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
$env:CANVAS_DATA_DIR = $testDir
try {
  node scripts/run-vitest.cjs run `
    test/qianwen-tts.test.ts test/qianwen-executors.test.ts test/qianwen-validation.test.ts `
    test/qianwen-agent-parity.test.ts test/qianwen-receipt.test.ts test/qianwen-external-access.test.ts `
    test/node-compliance.test.ts test/node-contract-snapshot.test.ts test/connection-matrix.test.ts `
    test/model-catalog-ui-read-guard.test.tsx test/cli-media-catalog-ui.test.tsx test/overlay-dismissal.test.ts `
    test/local-agent-audio-family-gating.test.ts test/paid-family-wiring.test.ts test/provider-preset-modality.test.ts `
    test/project-state-repair.test.ts `
    --maxWorkers=2 --minWorkers=1 --no-color
  $vitestExit = $LASTEXITCODE
} finally {
  Remove-Item Env:CANVAS_DATA_DIR -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $testDir -Recurse -Force -ErrorAction SilentlyContinue
}
```

**通过门槛**：退出码 0，`Test Files 16 passed (16)`，`Tests 457 passed (457)`（含千问 53 项 + 契约 337 项 + UI/门禁等 67 项）。

**开发者已在提交前实测过的结果（供对照，不能代替你重跑）**：
- Commit A 独立工作区实测：`typecheck:node` / `typecheck:web` / `eslint` / `verify:agent-access`（212 ops）/ `guard:agent-parity` / `build:production` 退出码均为 **0**，Vitest **16 文件 457/457 通过**。原始日志已存至 `qa/qianwen-voice-parity-2026-12-31/logs/commit-slice-*.log`。
- 已知**非本包**边界：仓库根 `npm run verify` 与全量 Vitest（597 文件）此前未完整通过（并行会话干扰/7 个 HEAD 与本机环境既有失败文件，清单见台账 `79` §5）。你不需要为并行/HEAD 既有失败判本包 FAIL，但**不得宣称根 `verify` 通过**。

---

## 4. 第二层验收：真实桌面 GUI + 真千问付费链路独立验收（核心）

> 遵循用户硬性验收标准：**离线测试不能冒充真实平台验收**。真实收费 Key、真实北京公网域名、真实桌面 GUI 窗口、真实外部 CLI 子进程与真实 MCP stdio 子进程缺一不可；全程对千问上游网络请求 **0 mock**。

### 4.1 真 Key 如何安全入场（推荐「用户在 GUI 填一次」，脚本零持有 Key）

- **首选方式（脚本完全不用接触 Key）**：验收 Agent 启动隔离测试桌面后，让用户本人在窗口「模型设置 → 千问连接」里粘贴 API Key 并点击保存。此后脚本调用 `model_validate`、`node_execute`、`model_binding_save` 只传 `connectionId` / `modelDefinitionId`，主进程内部解密使用已保存密钥，**脚本和临时文件全程不需要出现 API Key**。
- **备选方式（用户愿意在运行环境变量里提供 Key 时）**：验收脚本仅从 `process.env.QW_REAL_API_KEY` 读取，仅用于 MCP `model_connection_save`（MCP stdio 传参不写临时文件）与运行时内存中的只读 `query_voice` 校验。**严禁**用 `runCli` 传含 `apiKey` 的输入（CLI 用 `--input-file` 会把 JSON 写临时盘），严禁把 Key 打印到 stdout。
- 无论哪种方式：启动被测 Electron 的环境变量里 `delete env.QW_REAL_API_KEY`；验收脚本中检查回执/日志包含 `sk-` 长串即报错。

### 4.2 构建与启动隔离测试桌面（关键：OSCrypt `Local State` 坑）

使用当前 Commit A（或 Commit B，代码相同）构建的 `out/main/index.js`：

1. 先构建：主工作区若被并行构建占用，建议在 §3.1 的独立 worktree 里跑 `npm run build:production` 后，用该 worktree 的 `out/` 启动桌面（或直接使用 `D:\qw-verify-sandbox\out`——它已经是含去按钮改动的生产构建，但**推荐自己从 Commit A 构建一次以保证验收的是提交原貌**）。
2. 数据根与 profile 规则：
   - 数据根 `dataDir` 用 `Join-Path $env:TEMP ('qw-accept-' + 随机串)`，环境变量 `CANVAS_DATA_DIR = dataDir`、`CANVAS_LICENSE_DEV_BYPASS = '1'`（源码构建开发授权绕过）。
   - 启动 Electron 参数：`[appRoot, "--user-data-dir=$dataDir\chromium-main", "--local-agent-access"]`，`executablePath` 用仓库 `require('electron')` 返回的 exe 路径，通过 Playwright `_electron.launch` 启动。
3. **必须避开的坑——`PROVIDER_NO_KEY`（非产品 bug）**：
   - 未激活商业 license vault 时，软件用 Electron `safeStorage` 加密 Key（密文前缀 `enc:` 写入 `app.db`）。新版 Electron 的 OSCrypt 主密钥存放在 **`--user-data-dir` 下的 `Local State` 文件**（不是纯机器 DPAPI）。
   - 因此：**关闭桌面后如果换了一个全新的 `--user-data-dir` 而不复制原 profile 的 `Local State`，`safeStorage` 解不开密文，节点执行会报 `PROVIDER_NO_KEY`**（在发请求前本地抛出，零计费零回执）。
   - 正确做法：完全冷启动重开测试时，新进程**直接复用同一个 `--user-data-dir`**（删掉其中的 `Default`/`Session Storage` 之外的浏览器缓存非必须，保留 `Local State` 即可），或者新建 `chromium-reopen` 目录时**先复制 `chromium-main\Local State` 到 `chromium-reopen\Local State`** 再启动。建议每次测试开始时记录基准 `chromium-main\Local State` 并在每次 `launchDesktop` 前自动复制到目标 profile。

### 4.3 CLI 与 MCP 精确调用方式（实测可用）

`cliPath` = `path.join(appRoot, 'out', 'main', 'local-agent.js')`，调用时设 `env.ELECTRON_RUN_AS_NODE = '1'`、`executable = require('electron')` 的 exe 路径。

**CLI（不含 Key 的操作，如 `project create/open/save/get/export/import`、`graph get`、`node get/execute`、`run get`）**：

```js
// 输入通过 --input-file 传入 JSON 信封 { input: <body>, idempotencyKey?: "<每次唯一UUID>" }
// 子进程：spawn(electronExe, [cliPath, ...子命令数组, '--data-dir', dataDir, '--input-file', 临时json路径],
//          { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
// 成功后删除临时 json 文件；stdout 是 JSON，判断 response.status === 'completed'（exit code 0）。
// 子命令数组写法示例：
//   创建项目：['project', 'create']   body: { name: '验收项目' } → data.meta.id（或 data.id）
//   打开项目：['project', 'open']     body: { projectId }（桌面运行中调用，GUI 会切到该项目）
//   图读取：  ['graph', 'get']        body: { projectId, view: 'latest' } → data.graphVersion, data.unsaved, data.nodes
//   节点执行：['node', 'execute']     body: { projectId, nodeIds: [id], mode: 'single', confirmPaidRerun: true, expectedGraphVersion: gv }
//             → 返回 data.taskId 后用 ['run', 'get'] body: { projectId, taskId } 轮询至终态
//   节点详情：['node', 'get']         body: { projectId, nodeId }（轻量视图；完整 outputValues/nodeResult 去 project.json 读）
//   导出项目：['project', 'export']   body: { projectId, expectedGraphVersion: gv, fileName: 'unique-name.canvasbundle' }
//   导入项目：['project', 'import']   body: { filePath: 'roundtrip.canvasbundle' }
```

**MCP（stdio，真实 JSON-RPC 握手）**：用 `@modelcontextprotocol/sdk` 的 `Client` 与 `StdioClientTransport`：
- `command = electronExe`，`args = [cliPath, 'mcp', 'serve', '--profile', 'full', '--stdio', '--data-dir', dataDir]`，`env` 带 `ELECTRON_RUN_AS_NODE: '1'`。
- `await client.connect(transport)`，`await client.listTools()` 确认含 `model_connection_save`、`model_validate`、`model_binding_save`、`graph_patch`、`node_execute`（本任务未新增工具名，复用公共工具名，这是设计预期）。
- 调用：`client.callTool({ name: '<工具名>', arguments: { input: {...}, idempotencyKey: crypto.randomUUID() } })`；返回的 `structuredContent.status === 'completed'` 时取 `structuredContent.data`；`structuredContent.error` 或 `isError` 表示业务拒绝（注意拒绝门禁时应返回拒绝而非抛裸异常，具体按 `structuredContent` 解析）。

### 4.4 已验证可直接使用的请求体模板（参数照抄结构、改 ID 即可）

**（a）连接与模型定义**
- MCP `model_connection_save`（仅备选方式需要传 `apiKey`；若用户在 GUI 保存连接，跳过此步并改用实际 `connectionId`）：
  ```json
  { "id": "<connId>", "name": "验收千问连接", "protocol": "qianwen", "baseUrl": "https://cn-beijing.maas.qianwenaiapi.com/api/v1", "apiKey": "<仅由运行环境变量或用户GUI输入>", "enabled": true }
  ```
- 模型定义（可 GUI「添加 → 千问官方型号预设」选 `qwen-audio-3.0-tts-flash`；也可在窗口渲染进程内 `window.api.models.saveDefinition`）：
  ```json
  { "id": "<defId>", "connectionId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash", "name": "qwen-audio-3.0-tts-flash",
    "capabilities": [
      { "operation": "speech.synthesize", "asynchronous": false, "streaming": false, "acceptedAssetKinds": [], "producedAssetKinds": ["audio"], "controls": {} },
      { "operation": "voice.design", "asynchronous": false, "streaming": false, "acceptedAssetKinds": [], "producedAssetKinds": ["audio"], "controls": {} },
      { "operation": "voice.clone", "asynchronous": false, "streaming": false, "acceptedAssetKinds": [], "producedAssetKinds": ["audio"], "controls": {} }
    ], "enabled": true }
  ```
  （推荐优先用 GUI 官方预设按钮添加，同时验证 GUI 预设路径。）

**（b）MCP `model_validate` 与 `model_binding_save`**
- `model_validate` input（三项分别调）：`{ connectionId, modelDefinitionId: defId, operation: 'speech.synthesize' | 'voice.design' | 'voice.clone', confirmNetwork: true, confirmCost: true }`。
- 负例（零扣费）：先不传 `confirmNetwork` 调一次 `model_validate` → 必须拒绝（`NETWORK_CONFIRM_REQUIRED`），且未发上游请求；不传 `confirmCost` 同理拒绝；未验证的模型执行 `model_binding_save` 应返回/抛 `MODEL_NOT_VERIFIED`。
- `model_binding_save` input（三项分别调）：`{ featureKey: op, connectionId, modelDefinitionId: defId, operation: op, enabled: true }`。

**（c）MCP `graph_patch` 建 5 节点 + 2 连线**（`expectedGraphVersion` 先调 `graph.get` 获取）
```json
{
  "projectId": "<projectId>", "expectedGraphVersion": 0, "autoLayout": false,
  "ops": [
    { "action": "node.create", "ref": "spSeed", "nodeType": "speech", "title": "验收种子合成", "x": 40, "y": 40, "w": 440, "h": 980,
      "text": "清晨的阳光洒在安静的街道上，微风轻轻吹过树叶，带来一阵清新的气息。我们沿着河岸慢慢向前走，听着远处传来的鸟鸣声。",
      "config": { "backend": "qianwen", "providerId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash", "format": "wav", "qianwenSampleRate": 24000 } },
    { "action": "node.create", "ref": "vdNode", "nodeType": "voice-design", "title": "验收音色设计", "x": 540, "y": 40, "w": 440, "h": 980,
      "text": "温柔知性的女声，语调亲切自然，语速适中，吐字清晰，适合有声读物旁白与课程讲解。",
      "config": { "providerId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash", "previewText": "各位听众朋友大家好，欢迎收听千问音色设计的真实效果试听片段。" } },
    { "action": "node.create", "ref": "ttsNode", "nodeType": "tts", "title": "验收音色复刻", "x": 1040, "y": 40, "w": 440, "h": 980,
      "text": "参考音色复刻", "config": { "backend": "qianwen", "providerId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash" } },
    { "action": "node.create", "ref": "spDesign", "nodeType": "speech", "title": "设计音色接合成", "x": 540, "y": 1080, "w": 440, "h": 980,
      "text": "这是使用千问音色设计生成的音色所合成的真实配音，用来验证从设计音色到语音合成的完整链路。",
      "config": { "backend": "qianwen", "providerId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash" } },
    { "action": "node.create", "ref": "spClone", "nodeType": "speech", "title": "复刻音色接合成", "x": 1040, "y": 1080, "w": 440, "h": 980,
      "text": "这是使用千问音色复刻得到的音色所合成的真实配音，用来验证复刻音色在语音合成节点中的实际效果。",
      "config": { "backend": "qianwen", "providerId": "<connId>", "modelId": "qwen-audio-3.0-tts-flash" } },
    { "action": "edge.create", "ref": "eVdSp", "from": { "nodeId": "vdNode", "portId": "out-json" }, "to": { "nodeId": "spDesign", "portId": "in-voice" } },
    { "action": "edge.create", "ref": "eTtsSp", "from": { "nodeId": "ttsNode", "portId": "out-json" }, "to": { "nodeId": "spClone", "portId": "in-voice" } }
  ]
}
```
返回 `data.created` 含 `{ ref, nodeId }` 映射，保存好各节点真实 `nodeId`（形如 `shape:...`）。

### 4.5 真实付费链路验收场景与通过门槛（逐项打勾）

> **省钱提示**：建音色本身平台免费，合成按字符/时长计费（单价很低，整轮约几角到一两元量级），但**不要无意义循环重跑**。跑前先规划好断言，一次链路尽量收齐证据。每个验收步骤把截图（PNG）和回执 JSON 存到你自己的独立证据目录（不要覆盖 `qa/` 里开发者的既有证据），脚本回执需脱敏。

| # | 场景（入口组合） | 操作要点 | 通过门槛（必须全部满足） |
| --- | --- | --- | --- |
| R1 | 模型目录 UI（GUI） | 桌面主页点 `button[aria-label="模型设置"]`（若已在画布页先点 `button[aria-label="回到主页"]`），在 `[aria-label="模型供应商列表"] .gw-item` 选千问连接，观察 `main.gw-provider-catalog` | 面板中 `getByRole('button', {name:'北京默认地址', exact:true})` 与 `新加坡地址` 计数均为 **0**；页面 `innerText` 无「新加坡地址」地域切换提示行；Base URL `<input>` 值为 `https://cn-beijing.maas.qianwenaiapi.com/api/v1` 且可编辑；API Key 框为 `type="password"` 不回显明文。 |
| R2 | 三项 `model.validate`（GUI 与外部混用） | 选 `qwen-audio-3.0-tts-flash`：先做缺 `confirmNetwork` / 缺 `confirmCost` 负例（拒绝且零请求），再做未验证模型 `model.binding.save` 负例（拒 `MODEL_NOT_VERIFIED`）；随后真实验证三项（可 `speech.synthesize` 走 MCP `model_validate`、`voice.design` 走 GUI 验证按钮（处理原生确认弹窗或用 `confirmNetwork/confirmCost`）、`voice.clone` 走 MCP `model_validate`） | 三项真实返回 `status='verified'`；`message` 含「临时验证音色已自动清理」或等价说明（证明 `delete_voice` 成功）；验证器生成的临时音色不占账号配额（与节点音色不同）。随后 3 次 `model_binding_save` 全部 `completed`。截图含三个「· 已验证」徽章。 |
| R3 | 画布五节点链路（CLI/MCP 建图 + GUI/CLI 执行） | 用 §4.4(c) `graph_patch` 建 5 节点 2 连线，`project.open` 在 GUI 打开。① CLI `node.execute` 跑 `spSeed` 出种子人声；② GUI 点击 `vdNode` 的「设计音色」按钮（或外部 `node.execute`）跑 `voice-design`；③ 把 `spSeed` 产出的真实音频文件通过 GUI 文件选择（`<input type="file">` `setInputFiles` 或系统文件对话框钩子）上传到 `ttsNode` 并点「克隆音色」（或准备一段 ≥5 秒 16kHz 非静音人声 WAV 导入媒体库后用配置/执行器执行——**GUI 上传路径是开发者已跑通的方式，优先复现**）；④ 分别跑 `spDesign`（CLI `node.execute`）与 `spClone`（**GUI 点击卡片「合成语音」**） | 五个业务节点 `exec` / `nodeRun.status` 均为 `success`（落盘 `project.json` 节点 `meta.nodeRun` 核实，别只看 `node.get` 字符串）；`vdNode` 与 `ttsNode` 各产出一个形如 `qwen-audio-3.0-tts-flash-...` 的 `voice_id` 且 GUI 卡片 `innerText` 含该 `voice_id`（`tts` 卡 DOM 元素 `code.voice-id-value`）；`spSeed`、`spDesign`、`spClone` 与 `vd` 试听均产出非空本地音频，浏览器 `decodeAudioData` 可解码、时长 ≥1.5s、PCM 峰值 >0.05（非静音），**SHA256 互不相同的音频 ≥4 段**；`vd`/`tts` 卡片只出音色档案不额外重复合成（核对 `tts` 输出为 `voice.profile`）；执行后服务端只读 `query_voice` 查两个用户音色状态为 `OK`（未被节点误删）。 |
| R4 | 幂等防重放（外部 CLI `node.execute`） | 选一个已合成成功的 `speech` 节点（如 `spDesign`），用**同一个 `idempotencyKey`** 和完全相同的参数、同一 `expectedGraphVersion`（若图未变）再次执行 `node.execute` | 第二次调用**不产生新音频文件**：执行前后项目 `media` 目录文件列表与全部文件 SHA256 集合完全一致，节点 `mediaId` 不变，上游无重复合成扣费。如实记录第二次 CLI 返回的 `status` / `error.code`（不要预设不存在于代码里的错误码，若命令层报 `failed` 记录实际 `error.code`）。 |
| R5 | 防混用本地拦截（零扣费负例） | 构造把千问音色档案用于非千问后端、或换不同 `modelId`（如 `qwen-audio-3.1-tts-flash`）的 `speech` 消费该 `in-voice`（可通过 `node.create` 建新测试节点或临时改配置后恢复原配置） | 节点执行返回明确中文失败原因（非千问音色 / 不同千问连接 / `target_model` 不一致），在发网络请求前本地失败；千问控制台无对应新合成计费。测完清理临时测试节点。 |
| R6 | 非北京音色设计预检（离线预检或单测核对） | 不改动已验证连接（改 Base URL 保存会清空 `model_validations`！），直接运行 `qianwen-tts.test.ts` / `qianwen-validation.test.ts` 中非北京 `unsupported` 用例；若另建一条全新连接（新 `id`）手动填新加坡 Base URL，可 GUI 触发 `voice.design` 验证 | 返回 `unsupported` 且提示地域限制、不发真实创建请求（零扣费）。注意：非北京连接只做这一负例，测完不必保留。 |
| R7 | 完全冷启动重开恢复 | `Control+s`（或 CLI `project.save`）并轮询 `graph.get` 至 `unsaved === false`；**完全关闭整个 Electron 与 MCP 子进程**；用**同一 `--user-data-dir` 或已复制 `Local State` 的新 profile** 重新启动桌面，CLI `project.open` 打开该项目 | 两个 `voice_id` 保留；外部 `node.get` 五个节点 `exec` 均为 `success`；落盘媒体文件 SHA256 与关闭前逐一一致；GUI 框进视口后卡片 `innerText` 含完整 `voice_id` 且音色设计与合成卡的 `.node-audio-player` 可见；模型目录三项「已验证」徽章仍在、`apiKeyEchoed === false`（或连接列表无 `apiKey` 字段）、无地域切换按钮。 |
| R8 | 导出包与 Key 剥离（`project.export`） | 桌面运行中调用 CLI `['project','export']`，`fileName` 用 `accept-sample.canvasbundle`（**必须 `.canvasbundle` 后缀**，否则报 `INVALID_INPUT`；每次唯一防 `OUTPUT_EXISTS`） | 返回 `status='completed'`，文件生成于 `<dataDir>\agent-exports\`；SHA256 与回执 `data.sha256` 一致，`missingMediaCount === 0`；用 ZIP 方式解开（`Expand-Archive` 需改 `.zip` 临时副本，或用 Node 读 EOCD 解包），`project.json` 含两个真实 `voice_id`；对解压后全部文本与原始字节扫描真 Key（若你用 env 持有 Key 做扫描；若你全程未碰 Key，则确认包内 `connection`/`settings` 不含 `sk-` 且 `app.db`/`secret` 未被打入包——核对 ZIP 条目列表只含项目 JSON 与媒体文件）。 |
| R9 | 跨库导入全新空库（`project.import` + 新库 `project.open`） | **另起一个全新空 `importDir`**（初始 0 项目、0 模型连接），在其中 `mkdir agent-exports` 并放入导出包副本（文件名如 `roundtrip.canvasbundle`）；启动 `importDir` 的**全新真实桌面并保持运行**；对该 `importDir` 调 CLI `project.import` `{ filePath: 'roundtrip.canvasbundle' }`；成功后对该 `importDir` 调 CLI `project.open` 并在新桌面查看 | 桌面关闭状态下跑 `project.import` 会报 `APP_NOT_RUNNING`（这是预期的中介约束，不算产品 bug）；在桌面运行中执行必须 `status='completed'`、`data.committed === true`、`missingMediaCount === 0`、`sha256` 与包一致、节点数/边数/媒体数与导出一致；新库媒体文件 SHA256 全部命中导出包内媒体哈希；新库 `project.json` 含原 `voice_id` 且不包含旧 `dataDir` 绝对路径；新库 GUI 打开导入项目后能看到节点参数、参考语音与音色卡片信息；**新库模型连接列表仍为 0（Key 与连接不随项目包导入）**，卡片显示需配置千问模型连接的提示。关闭新桌面后清理整个 `importDir`。 |

### 4.6 自动化交互常见坑（避免验收脚本自身翻车误判 FAIL）

1. **tldraw 视口裁剪**：视口外的节点 shape 在 DOM 中是 `visibility: hidden`，`locator.isVisible()` 为 false 或 `innerText` 取不到完整卡片文本。**`scrollIntoViewIfNeeded` 不会移动 tldraw 相机**，`locator.click()` 卡片标题文字会进入富文本编辑态、弹出文本工具栏并吞掉后续 `Shift+1` 等快捷键（开发者在这上面踩过多次）。
   - **可靠做法**：先 `keyboard.press('Escape')` 两次、`Shift+1`（缩放适应全部），若目标在视口外，按 `h`（手型工具），读取目标 `[data-shape-id="..."]` 的 `boundingBox()`，在视口空白处用 `mouse.down` → `mouse.move(目标位移, {steps:15})` → `mouse.up` 把目标卡片中心拖到屏幕中心（最多补偿 3 次，起点钳制在视口内）；再按 `v` 切回选择工具；点一块不在任何卡片上的空白处清选中框；用 CDP `session.send('Page.captureScreenshot', { format: 'png' })` 截图（带 12s 超时保护），**不要用 `locator.screenshot()`**（可能卡 `waiting for fonts` 超时）。播放器可见性在卡片进入视口后用 `locator('div.node-audio-player').first().isVisible()` 判断。
2. **Radix / 自定义下拉弹层残留**：点模型下拉后未选中项会留下 `[data-radix-popper-content-wrapper]` 遮挡后续按钮，点任何按钮前先 `keyboard.press('Escape')` 并确认弹层关闭。下拉选项文案通常是 `连接名 · 模型名`（不含英文 `modelId` 全称），按可见名称选。
3. **`voice_id` 视觉省略号**：卡片上 `voice_id` 可能因 CSS 省略号视觉上截断，但 DOM `innerText` 含完整字符串；断言以 `innerText` / 落盘 JSON 为准（`innerText` 含完整 ID 即为通过）。
4. **`node.get` 返回轻量视图**：完整 `outputValues`、`meta.nodeResult` 在 `<dataDir>/projects/<projectId>/project.json` 的 `tldrawSnapshot` 节点对象 `meta.nodeRun` / `meta.nodeResult` / `meta.nodeExtra` 中，写脚本读这里。
5. **CLI 占用的正常重试**：节点刚跑完短暂出现 `RESOURCE_BUSY` 时可在 45s 内间隔 1s 重试受理（但若出现原生「解除配音任务拦截」弹窗，必须先处理弹窗分支，不得盲重试）。
6. **原生弹窗**：GUI 模型验证与 5xx 后重新执行可能弹出主进程 `dialog.showMessageBox`。不要在无人值守时把自动化卡死：如用户在旁可请用户确认；纯自动化观察 `dialog.showMessageBox` 只在**受控模拟层**由测试脚本安全注入返回值，真 Key 验证优先用带 `confirmNetwork/confirmCost` 的 `model.validate` 走外部通道或在 GUI 及时人工点击「确认验证」。

---

## 5. 本包已留存的证据索引（供你核对与对照，不可直接当成你自己的独立验收结果）

### 5.1 开发者在干净提交切片上刚跑的离线证据
路径：`D:\software\free-creation\qa\qianwen-voice-parity-2026-12-31\logs\`（`qa/` 已被 `.gitignore` 忽略，属本机文件证据，不入 Git）：
- `commit-slice-typecheck-node.log`、`commit-slice-typecheck-web.log`、`commit-slice-eslint.log`（退出码均 0）
- `commit-slice-vitest-457.log`（16 文件 457/457 通过，退出码 0）
- `commit-slice-build-production.log`（`BUILD_ENTRY_CHECK { target: 'production', required: 6, qaEntries: 0 }`）
- `commit-slice-main-after-reset-guard.log`（提交推进后，主工作区合并并行改动下 `guard:agent-parity` 退出码 0：222 ops、237 IPC + 49 canvas 分母、日志门禁全过）
- 同目录 `commit-slice-meta.json`：记录 Commit A 哈希、父哈希、tree 哈希、51 个文件清单与执行时间。
- `qa/qianwen-voice-parity-2026-12-31/manifest.json` 已重算覆盖上述新增文件；该目录所有文件经全量字节扫描，真 Key 命中数为 **0**。

### 5.2 开发者此前的真 Key 付费链路证据（模型 `qwen-audio-3.0-tts-flash`）
- `qa/qianwen-voice-parity-2026-12-31/realkey-receipt.json`：`status: 'passed'`，30/30 checks（含三项验证、五节点执行、幂等、冷重开、导出与跨库导入全新空库）。
- 同目录当前去按钮 UI 真 Key 截图：`rk01`（去按钮 + 自动北京 URL）、`rk02`（三项已验证）、`rk03`（画布节点）、`rk04`（冷重开恢复）、`rk05`（导入新库后参数/参考语音恢复且新库 0 连接凭据）。
- `qianwen-realkey-export-sample.canvasbundle`：真实导出包样本（ZIP 容器，1,184,366 B）；`realkey-diagnostics-extract.jsonl`：脱敏诊断事件摘录（500 条内，0 Key）。
- **严禁直接执行** `qa/.../scripts/qianwen-realkey-*.cjs` 重跑：它们是断点续跑脚本快照，依赖已删除的中间回执文件且会真实建音色/扣费。请按 §4 在全新隔离数据目录独立编写你的验收脚本。
- 旧文件 `receipt.json`、`reopen-receipt.json`、`01`–`05` PNG 属于**去按钮前旧构建 + 受控模拟/假 Key 401 层**（`01` 里能看到已删除的地域按钮），仅供追溯，不能当当前 UI 或真 Key 证据。

### 5.3 用户千问账号上目前已有的自定义音色（验收时请区分，不要误删用户资产）
以下 3 个音色是开发者真 Key 验收留下的（验证器自建的临时音色均已自动删除，不在内）：
1. `qwen-audio-3.0-tts-flash-vd-vd0b7cad-534f351f83ea4e01b3ae6abef7e819b4`（开发者主验收设计音色）
2. `qwen-audio-3.0-tts-flash-cse40c23-09462a4e9d4e4194a286d1d5d3c47891`（开发者主验收复刻音色）
3. `qwen-audio-3.0-tts-flash-vd-vd69bd4c-aae144a160204161b62fc0f69a634c37`（早期调试多产出的设计音色）

平台规则：设计/复刻共享 1000 个自定义音色配额、1 年未用平台清理、建音色免费、合成计费、音色设计仅北京地域支持。你独立验收新产生的用户音色归用户决定是否保留，**不要擅自调用 `delete_voice` 删上面 3 个或用户已有音色**。

---

## 6. 已知未覆盖边界（本包不宣称覆盖，验收时如实评估是否需单独提风险）

- 真 Key 仅验证过 `qwen-audio-3.0-tts-flash`；预设中的 `3.1-tts-plus/flash`、`3.0-tts-plus`、`4-tts`、`cosyvoice-v3.5-plus`（无系统音色）未用真 Key 逐个验证。
- 真 Key 下未人为制造上游 5xx / 超时 / 限流去触发 `TASK_OUTCOME_UNKNOWN` 与原生人工核对弹窗（该闭环在受控模拟层与 `qianwen-receipt.test.ts` 测过；真 Key 下测了同幂等键重放）。
- 未打 NSIS 安装包、未测 TPM 正式商业授权（源码生产构建用 `CANVAS_LICENSE_DEV_BYPASS=1` 启动）、未测多桌面窗口同时编辑同一项目。
- 根 `npm run verify` 未跑、全量 Vitest 未完整通过（台账 `79` 第 3、11 项模板保持未勾，含 7 个非千问 HEAD/本机环境失败归因）。
- 新加坡非北京地域未另建真 Key 连接实测（`voice.design` 非北京 `unsupported` 预检有单测覆盖）。
- 文档参考（用户提供的千问官方指南，若需核对协议细节）：
  - `https://aka.doubaocdn.com/s/4WpfNQb7rM`
  - `https://aka.doubaocdn.com/s/yttSpiz2fo`
  - `https://aka.doubaocdn.com/s/iWxxVxTVB5`

---

## 7. 交付给你的验收结论格式（请按此结构输出给用户）

1. **总体结论**：`PASS` / `PASS WITH NOTES` / `FAIL`（写明针对 Commit A `5e254c83aca2d73fe1af1c32b48d525b122b6088` 与主工作区合并态各自的结论）。
2. **源码审查结果**：§2.3 的 9 条红线逐条 `PASS/FAIL` + 代码行号证据。
3. **离线验收结果**：每条命令的实际退出码、关键输出（ops 数、IPC 分母、Vitest 文件数与用例数、构建 `BUILD_ENTRY_CHECK`）、worktree 路径与清理确认。
4. **真实环境付费验收结果**：§4.5 的 R1–R9 逐项 `PASS/FAIL/BLOCKED`（例如用户未提供真 Key 则 R2–R5、R8–R9 记 `BLOCKED`，绝不能用离线结果顶替），附截图路径、回执关键字段、音频时长/SHA256 统计、冷重开与跨库恢复结果、Key 明文扫描结果。
5. **发现的问题清单**（按 P0/P1/P2 分级）：现象、复现步骤、预期 vs 实际、涉及代码位置；若没有问题明确写「未发现阻断问题」。
6. **遗留风险与未测边界**：本次你实际没测到的项（包括你的环境限制，如未做 NSIS、未用某些型号等）。
7. **清理确认**：临时 worktree 已清理（junction 安全解除）、测试 Electron 进程已退出（用户/并行桌面未受影响）、临时含密测试数据目录已删除、所有脚本/日志/截图无 Key 明文。
