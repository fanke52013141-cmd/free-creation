# B 交付台账：声明式 `custom-http` 图片模型接入（2026-12-31）

本包完成 A → C1 → B 中的 B；C2「未完成步骤安全续跑（`run.resume`）」未在本包实现。A/C1 交付见 [78 台账](./78-creative-profile-run-recovery-2026-12-31.md)。

## 产品作用与未做的问题

- 解决的问题：每接入一个新的第三方图片模型，如果它的请求字段、响应结构或异步查询方式与现有供应商不同，目前必须改代码并发版。B 把“怎么发请求、怎么读回图片”变成连接上的声明式映射：填模板 → 离线校验 → 真实生图验证一次 → 节点和外部 Agent 才可用。
- 不做会怎样：非标准图片接口无法接入；若靠临时脚本或手工拼接，密钥容易散落到请求模板、日志或外部下载地址，提交超时后也容易重复调用造成重复扣费。
- 首版范围：只支持 `image.generate` 文生图。支持固定 HTTPS JSON 同步响应或提交→轮询→取图，支持返回 HTTPS 图片 URL 或 Base64/Data URL；不支持参考图、图片编辑、视频、语音、文本、向量、multipart、WebSocket、自定义签名、脚本、表达式或远程脚本。

## 入口与一致性

- GUI：模型设置 → 厂商模板选择“自定义 HTTP（声明式映射，仅文生图）”，编辑 `custom-http@1` JSON 或粘贴 cURL 提取草稿；保存前本地校验，保存连接后添加模型并发起真实生图验证。提取和校验与外部操作复用 `src/shared/custom-http.ts`、`src/shared/custom-http-curl.ts`，不另写一套规则。
- CLI / MCP：`model.connection.save` 接受 `protocol=custom-http` 与 `metadata.customHttp` 声明；新增离线操作 `model.customHttp.validateConfig`（返回是否合法及带路径的结构化问题，不回显请求体/密钥）与 `model.customHttp.importCurl`（只解析标准 cURL，不执行 shell，回执剥离 Authorization/Cookie/API Key、疑似秘密字段与查询参数）。真实验证继续复用 `model.validate`（必须显式确认联网与可能费用），不新增绕过验证的入口。
- 不可用状态：未验证前节点和外部绑定不可用；映射内容变化、Base URL/请求头/密钥变化会清除已有验证与功能绑定。`provider.testConnection` 对 `custom-http` 不发送通用只读探测；`model.discover` 不提供 `custom-http` 模型列表，模型 ID 手动填写。

## 安全与执行边界

- 声明严格 Schema：仅固定 `protocol=custom-http@1`、`sync` 或 `async` 两种模式；占位符只允许 `{{prompt}}`、`{{model}}`、`{{size}}`、`{{aspectRatio}}`，轮询路径只允许 `{{taskId}}`，请求体必须包含 `{{prompt}}`；不支持的特性返回稳定错误码 `UNSUPPORTED_PROTOCOL_FEATURE`，格式错误返回 `INVALID_CUSTOM_HTTP_CONFIG`。
- 网络：只允许 HTTPS；Base URL 不含凭据/查询串/片段；拒绝本机、私网、链路本地、云元数据地址，原生传输在连接时再次校验 DNS 解析结果；不跟随重定向；响应 JSON/图片有大小上限。响应图片下载为无凭据 GET，不转发 API Key 或连接头；图片 URL 含密钥、非 HTTPS 或私网地址时拒绝。
- 密钥：只存设备密钥库/系统加密，不进入声明（cURL 导入会剥离）；鉴权只支持 Bearer 或一个指定的 Header Key；连接头不能覆盖鉴权或传输管理头。外部 cURL 导入回执不含 secret。
- 运行：独立主进程驱动复用生成准入、费用确认、取消信号、网关回执、媒体落库与既有日志事件；异步提交拿到任务号即持久化，超时/重试只轮询原任务，不重新提交。同步提交超时或 2xx 后解析/下载失败保持结果未知，不允许换幂等键重发；明确 4xx/401/403 拒绝才释放预约。真实验证通过同一协议核心执行一次真实请求并解码图片，不落项目媒体。
- 兼容性：仅新增 `custom-http` 协议枚举、连接只读元数据字段、两个离线操作及对应输出 Schema，既有操作字段与错误语义不变；旧客户端可忽略新协议。

## 验证证据（离线）

- `test/custom-http-protocol.test.ts` 14 项：声明校验、同步/异步结构、占位符与禁用特性、字面私网地址、连接头冲突、cURL 剥离密钥/拒绝 multipart/WebSocket/签名/命令替换、离线操作输出 Schema 与脱敏。
- `test/custom-http-runtime.test.ts` 10 项：同步 URL/Base64、鉴权与无凭据下载、4xx 释放与 5xx 保留未知、异常下载地址拒绝、异步提交/轮询/原任务只轮询、失败与等待超时状态、验证适配器与异步任务号记录。
- `test/custom-http-gateway.test.ts` 6 项：模型目录保存与严格拒绝、真实验证后写入验证、同语义声明不误清验证、映射变更清验证、目录连接投影到网关（含声明与密钥）、网关异步恢复只轮询原任务并落盘、同步提交超时后不重发、同步成功落盘与日志脱敏。
- `test/custom-http-external-access.test.ts` 2 项：外部离线操作、连接/模型保存、错误码、映射变更回执、验证前必须确认。
- 门禁：`npm run typecheck:node`、`npm run typecheck:web`、本批文件 ESLint（0 error）、`npm run guard:agent-parity`、`npm run verify:agent-access`、`npm run verify:logging`、`node scripts/audit-business-actions.cjs` 通过；契约与动作清单/变更影响已按规则刷新。工作区并发改动保留。

## 未覆盖边界

- 未使用真实第三方 `custom-http` 供应商（真实账号、公网 DNS/TLS、供应商签名/限流/响应结构）做端到端验收；未在真实 Electron 界面点击保存/cURL 导入/验证按钮，也未做原生 CLI/MCP 进程与安装包验收。
- 原生 HTTPS 连接与连接时 DNS 复核未在真实网络环境用假 DNS 重绑定服务做动态测试，仅通过字面地址与协议核心测试、代码边界检查覆盖。
- 同步请求结果未知时回执保持占用，需人工核对；C2 的自动续跑/恢复衔接尚未实现。
- 全仓 `npm run verify` 仍受工作区既有未跟踪脚本/输出文件 lint 报错影响（非本批文件）。
