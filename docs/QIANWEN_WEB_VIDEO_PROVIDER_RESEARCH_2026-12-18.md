# 千问创作（create.qianwen.com）网页额度接入 Canvas Studio 可行性调研

日期：2026-12-18
状态：调研 + 最小链路实测已完成；未改动画布代码。

## 1. 结论

**可行。** 网页的「AI 生成 · 视频」本质上是「登录 Cookie + 同源 Web API」，可以在 Canvas Studio（Electron）里用
「内嵌登录会话窗口 + 页面上下文同源 fetch」的方式复刻，把网页账号的积分额度变成画布的视频供应商通道。

实测已走通：登录态 → 页面内查额度 → 页面上传首帧 → 网页 UI 提交一条 480P·2s 首尾帧视频（扣 15 积分）→ 等待完成 →
拿到 `quark-aistudio-cdn.quark.cn` 的 mp4 地址 → 本机 Node 免登录下载成功（video/mp4，1,303,535 bytes）。

未完全打通的一环：`POST /api/web/ai/video/function` 的 **请求体 params 结构**（提交动作的精确字段）。
目前提交是在网页 UI 上点的，接口字段还需再抓一次真实提交体。

## 2. 页面能力（模型 / 模式 / 参数）

顶部模型下拉（视频生成）共 7 个模型，前缀与 scene key 对应如下：

| 模型显示名 | scene key 前缀 | 场景（text / first-frame / first-last-frame / reference） |
| --- | --- | --- |
| HappyWan Prime | `happywan_prime_*` | t2v / first_frame_i2v / frame_i2v / multi_ref_video |
| HappyWan | `happywan_*` | 同上 |
| Wan 3.0 Prime | `wan30_prime_*` | 同上 + omni_ref_others、vid_edit |
| Wan 3.0 | `wan30_*` | 同上 + omni_ref_others、vid_edit |
| HappyHorse 1.1 | `hh11_*` | t2v / first_frame_i2v / frame_i2v / multi_ref_video |
| Seedance 2.5 | `seedance25_*` | 同上 |
| Seedance 2.5 Flash | `seedance25_flash_*` | 同上 |

对应关系来自 `localStorage['model_scene_keys_cache']`，与画布视频节点已有的
`VideoGenerationMode = 'text' | 'first-frame' | 'first-last-frame' | 'reference'` 完全同构，能力表可直接映射。

以 Wan 3.0 为例的 UI 选项（实测）：
- 模式：首尾帧生成 / 多参考生成（多参考最多 5 张图）
- 模式切换会改变默认时长（首尾帧 · Wan 3.0 默认 15s）
- 分辨率：480P / 720P / 1080P
- 比例：9:16 / 4:3 / 1:1 / 3:4 / 16:9（上传首帧后变「自适应」）
- 时长：2s–30s 滑杆
- 其他开关：智能配音 开/关

## 3. 接口与登录态（实测）

### 3.1 登录态

- 登录 Cookie 中 `tongyi_sso_ticket` 是 **HttpOnly**，页面 JS / `document.cookie` / CookieStore API 都读不到。
- 反证：用 Node 直接带 `document.cookie`（含 ctoken、sn、tfstk、isg、tongyi_sso_ticket_hash 等）调用
  `POST https://ai-studio-create.qianwen.com/api/web/credit/total` → 返回
  `{"code":2007,"msg":"用户未登录错误, cookie中tongyi_sso_ticket不能为空"}`。
- 但在页面上下文（create.qianwen.com 同源）直接 `fetch(..., {credentials:'include'})` 同一个接口 → `code:0` 成功。
- 结论：**必须在持有登录态的浏览器会话里发请求**（Electron BrowserWindow + 持久 partition）。

### 3.2 已确认可调用的接口（同源页面 fetch，无需额外签名头）

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/web/credit/total` | POST | 剩余积分，`data.totalAmount`（实测 12280 → 生成后 12265） |
| `/api/web/credit/scene/list` | POST | 全量计费场景价目表（按 scene × 分辨率 × 时长） |
| `/api/web/credit/info` `/api/web/credit/scene` | POST | 额度信息 |
| `/api/web/assets/v1/list` `/api/web/assets/v1/batch/get` | POST | 素材 / 任务详情类查询 |
| `/api/web/v1/upaas/ws` | POST | 任务进度消息通道（配合 `rmbsync-upaas.qianwen.com/api/v1/ws/ack`） |

### 3.3 提交接口（已看到，未完全解析）

```
POST https://ai-studio-create.qianwen.com/api/web/ai/video/function
  ?biz_id=ai_image&bizSource=createWeb&sign=<gzip+base64>&ai_ts=...&req_id=...&pr=kkpcweb&fr=win
Body: { "params": { ... }, "chid": "<时间戳+随机串>" }
```

- `sign` 是风控 SDK 生成的 gzip+base64 串，解压后是 `clt-acs-sign` / `clt-acs-reqt` / `eo-clt-dvidn` 等字段（Alibaba ACS 风控）。
- 探测：缺 `params` → `params: params不能为空`；缺 `chid` → `chid: need chid`；两者都给（params 为空）→ `code 500 系统异常`。
- 因为没有抓到真实提交的请求体，`params` 的字段名/嵌套还没确认；且风控 `sign`/`chid` 由页面内的安全 SDK 生成，外部手工复刻成本高、很脆弱。
- **建议：提交动作也放在页面上下文里发起**（或直接驱动页面 UI），让页面自己的 SDK/签名逻辑生效，不去逆向签名算法。

### 3.4 任务与结果

- 任务记录字段（页面 `sessionStorage['_z_asset_cache']` 中观察到）：
  `record_id` / `task_id` / `status` / `gmt_create` / `estimated_completion_time` / `extra.{query, scene, model, params{size,resolution,duration,attachments,attachmentType}}` / `result_videos[]`。
- `result_videos[i]` 带 `url`（OSS 签名地址）、`cdn_url`（`quark-aistudio-cdn.quark.cn` + `auth_key`）、`play_url`、`cover`、`duration`。
- 结果 CDN 实测：不带任何 Cookie，Node 发 Range 请求 → `206`，`content-type: video/mp4`，总长 1,303,535 bytes，可下载。
- 任务耗时参考：Wan 3.0 · 480P · 2s · 首尾帧 → 页面显示提交于 00:44，预计 00:52 完成，期间提示「当前访问火爆，正在排队中…」「AI加速生成中 39%→79%」。

## 4. 接入 Canvas Studio 的方案

现有代码里视频通道已经是「供应商 specId → 适配器」结构：
`src/shared/types/index.ts`（ProviderSpecId / PROVIDER_SPECS）→ `src/main/gateway/video.ts`（adaptersFor:
submit / poll / finalize）→ `src/shared/video-capabilities.ts`（VideoCapabilities）→ 视频节点。
本机 CLI 通道 `dreamina` / `vidu` 就是这种模式，可照抄其接线方式。

### 4.1 推荐架构（网页额度通道）

1. **会话桥**（新增，如 `src/main/qianwen-web/session.ts`）
   - Electron `BrowserWindow`（`webPreferences.partition: 'persist:qianwen-web'`）加载 `https://create.qianwen.com/...`，第一次让用户自行扫码/手机号登录。
   - 登录态持久化在 partition 里（HttpOnly cookie 自然带上）。
   - 主进程用 `webContents.executeJavaScript()` 在该页面上下文调同源接口，回传 JSON 给主进程。
2. **网关适配器**（`src/main/gateway/video.ts` 的 `adaptersFor` 增加 `specId === 'qianwen-web'` 分支）
   - submit：页面上下文调 `video/function`（params 待确认）或驱动页面 UI 提交；拿到 `task_id`。
   - poll：轮询任务记录 / 页面进度（`assets/v1/batch/get` 或 upaas 通道）；超时按现有 30 分钟。
   - finalize：拿到 `result_videos[0].cdn_url` → 复用现有 `downloadToTempFile` 下载入资源库，走原有后续流程。
3. **能力表**（新增 `src/shared/qianwen-web-models.ts` + `video-capabilities.ts` 注册 profile）
   - 7 个模型 × 场景映射到 `text / first-frame / first-last-frame / reference`
   - resolutions: 480P / 720P / 1080P（按模型可能不同）；durations 2–30s（按模型）；ratios 9:16 / 4:3 / 1:1 / 3:4 / 16:9（+ 自适应）
4. **设置面板**：新增「千问创作（网页额度）」供应商卡片（仿 `DreaminaSessionControls.tsx`）：打开登录窗口 / 登录状态 / 剩余积分。
5. **计费展示**：读取 `credit/total` 和 `credit/scene/list`，在视频节点显示本次预估积分。

### 4.2 备选 / 兜底方案

- **页面 UI 自动化**（内嵌窗口 + executeJavaScript 填表/点按钮/读 DOM 的 video.src）：不依赖内部接口字段，抗改版弱（class 名可能变），速度慢，适合作为 PoC 或 API 失效兜底。
- **官方 DashScope（通义万相）API**：正式接口、稳定、可并发，但按量付费，不走网页积分/会员额度。可留作可选的「正式通道」。

## 5. 风险与边界

1. 非公开 Web 内部接口，无稳定性承诺；页面改版/加签/改字段随时可能失效。
2. 风控：`sign`（ACS）+ `chid` + `sec.qianwen.com` 安全 SDK；高频/并发/异常环境可能触发验证码或账号风险。建议串行、限速、与网页共用同一登录态，不保存账号密码。
3. 合规：复用网页登录态消耗账号积分属于灰区，**仅限本地个人自用**，不建议对外分发或做成产品功能。
4. 登录态过期需重新登录；提交失败也可能扣积分。
5. 结果 URL 带 `auth_key`（有效期约 15 天），完成后应尽快下载落盘到画布资源库。
6. 排队与耗时波动大（本次 2s 视频约 8 分钟），需沿用长超时 + 轮询机制。

## 6. 下一步（若确认推进）

1. 搭「隐藏登录窗口 + executeJavaScript 桥」原型，验证在 Canvas Studio 里登录态可用（读 credit/total）。
2. 抓一次真实提交的请求体（在页面上下文挂载 fetch 拦截或读取前端提交函数），补全 `video/function` 的 `params` 结构。
3. 先做 Wan 3.0 的 4 个场景（text / first-frame / first-last-frame / reference）打通「提交→轮询→下载→视频节点」。
4. 再铺满 7 个模型的能力表与设置面板。
## 7. 补充记录（2026-12-18 07:24）

- 历史记录上的「再次生成」可以直接重放该任务的参数再提交一次：实测新增了一条 480P · 2s · 首尾帧 · Wan 3.0 任务，扣 15 积分（余额 12265 → 12250），页面重新进入「AI加速生成中，预计 7点29分完成」。说明「记录参数重放」这条通路成立，也再次确认提交仍走 `POST /api/web/ai/video/function`。
- 提示词里的「@ 逻辑」：页面上的 `@图片1 / @图片2 / @音频1` 不是普通文本；服务端记录里存成 `{image:<assetId>}图片1（描述）`、`{audio:<assetId>}…` 的占位格式，引用的是先上传得到的素材 assetId。画布接入时要：
  1. 把连到视频节点的参考图 / 视频 / 音频先上传为千问素材（上传接口尚未完整抓取）；
  2. 首尾帧生成走独立的「首帧 / 尾帧」槽位（不是正文 @）；多参考生成则把素材以 @ 占位符写进提示词。
- 参考素材类型实测（2026-12-18 07:4x）：
  - 「首尾帧生成」模式的上传控件：2 个 file input，`accept=image/jpg,image/jpeg,image/png,image/webp,image/bmp`，`multiple=false`（只收图片，对应首帧 / 尾帧）。
  - 「多参考生成」模式的上传控件：1 个 file input，`multiple=true`，`accept=image/* + video/mp4,video/quicktime + audio/mpeg,audio/wav + docx/doc/pdf/txt/md/xlsx/xls/pptx/ppt` → 参考素材支持**图片、视频、音频**（以及文档）。
  - 因此「参考模式（reference）」的画布输入端口需同时支持 图片 / 视频 / 音频 三类素材；能力表要标注每类素材的类型与上限（按模型可能不同）。
  - 视频的 @ 占位格式尚未抓到实例：按现有 `{image:<assetId>}` / `{audio:<assetId>}` 规律推测为 `{video:<assetId>}`，待抓一条带视频参考的记录确认。
  - 注：历史记录里自然语言提示词中的 `@孩童`、`@幼麋鹿` 这类是用户写的指代词，不是素材占位 token；真正绑定素材的是系统插入的 `{type:assetId}…` 占位。
- 待办不变：在页面上下文拦截一次真实提交，拿到 `params` 的完整字段结构后，即可实现画布侧自动提交。

## 8. 落地实现与真机验证结果（2026-12-18）

### 8.1 实现概览

- **供应商与模型**：新增 `qianwen-web`「千问创作（网页额度）」，首次启动自动预置（`src/main/index.ts`），含 7 个视频模型（HappyWan Prime / HappyWan / Wan 3.0 Prime / Wan 3.0 / HappyHorse 1.1 / Seedance 2.5 / Seedance 2.5 Flash）；能力表在 `src/shared/qianwen-web-models.ts` 的 `QIANWEN_WEB_VIDEO_PROFILES`。
- **会话桥** `src/main/gateway/qianwen-web-bridge.ts`：独立会话分区 `persist:qianwen-web` + 隐藏 `BrowserWindow`（`show: false`，空闲自动销毁，应用退出时 `closeQianwenBridge` 关闭）；提供 `qianwenPageFetch`、`qianwenPageStamp`、`qianwenSessionStatus`、`openQianwenLoginWindow`、`hideQianwenLoginWindow`、`logoutQianwen`。新增 IPC `gateway:qianwen:status / login:open / login:hide / logout`（`src/shared/contracts/index.ts`、`src/main/ipc/gateway.ipc.ts`、`src/preload/index.ts`）。
- **视频网关** `src/main/gateway/qianwen-web-video.ts`：`submitVideoWithQianwen` / `pollVideoWithQianwen`；`src/main/gateway/video.ts` 接入 `adaptersFor`、`cliVideoInput`、`pollLoop` 的 `DEFINITIVE_CODES`（`QIANWEN_AUTH_REQUIRED`、`QIANWEN_PRE_SUBMIT`）、`isTransientPollError`（`QIANWEN_POLL_TRANSIENT`）与 `controlVideoTask`。轮询超时沿用 `VIDEO_TIMEOUT_MS = 30 分钟`（网页排队慢，不提前判超时）。
- **素材三步上传**：页面上下文 `POST https://aistudio-resource.qianwen.com/1/oss_token` → 主进程 Node fetch `PUT` 到 OSS（`ai-studio-resource.<region>.oss.aliyuncs.com`，兼容 `.oss.` 与 `.oss-` 两种域名）→ `POST /1/oss/callback` 换取 `material_id`。预提交阶段（上传素材 + requireStamp）的异常统一包装为 `QIANWEN_PRE_SUBMIT`，`INVALID_INPUT` 原样抛出，避免失败任务被误判为 unknown 占住节点。
- **提交与轮询**：`POST https://ai-studio-create.qianwen.com/api/web/ai/video/function?biz_id=ai_image&bizSource=createWeb&pr=kkpcweb&fr=win`，body 含 `model / rootModel / prompt / originPrompt / params / genMode / fpFrom` + stamp（`chid / token / browserId / timestamp / nonceId / signKey / product / platform`）。
  - 多参考：`genMode: 'multi_ref'`、`attachmentType: 1`，提示词内 `{image:<materialId>}` / `{video:<materialId>}` / `{audio:<materialId>}` 占位符，`attachments` 带素材引用。
  - 首尾帧：`genMode: 'vid_gen'`、`attachmentType: 0`，`params.size: 'origin'`（画幅跟随首帧），`attachments` 依次为首帧、尾帧两张图片（不带音频/视频参考）。
  - 查询：`POST /api/web/assets/v1/batch/get`，`content.status` 1 成功 / 2 处理中 / 3 失败；查询接口抖动抛 `QIANWEN_POLL_TRANSIENT` 由既有 `pollUpstream` 容错；上游 `code 2007` 视为未登录 → `QIANWEN_AUTH_REQUIRED`。成功后下载 `result_videos` 落盘入库为画布视频素材，并自动新建输出视频节点。
- **画布与设置面板**：`src/shared/video-capabilities.ts`、`src/shared/provider-driver.ts`、`src/shared/types/index.ts`、`src/shared/engine/executors/video.ts`、`src/renderer/src/nodes/specs/bodies/video.tsx`、`media-mentions.ts`、`ImageMentionPrompt.tsx`（@ 菜单图片/视频/音频三类参考卡、首尾帧模式与「使用尾帧」、画幅/时长/分辨率/同步音频）；`src/renderer/src/gateway/QianwenSessionControls.tsx` + `ProviderSettingsPanel.tsx`（登录千问创作 / 刷新状态 / 退出登录 / 积分显示）；`browserMock.ts`、`app.css` 同步。

### 8.2 真机验证（Electron 桌面 + 真实网页账号）

| 用例 | 模式 · 模型 | 输入 | 参数 | 耗时 | 扣积分 | 回传节点 |
|---|---|---|---|---|---|---|
| ① | 多参考 · HappyWan Prime | `@图1` + `@音频1` | 16:9 · 2 秒 · 480p · 同步音频 | 约 4 分 35 秒 | 40 | `04 video`（854×480，H.264+AAC，2.04s） |
| ② | 多参考 · HappyWan Prime | `@图1` + `@视频1` + `@音频1` | 同上 | 约 2 分 25 秒 | 80 | `06 video`（854×480，2.04s） |
| ③ | 首尾帧 · HappyWan Prime | 首帧 I-W + 尾帧 I-P | 画幅跟随首帧 · 2 秒 · 480p | 约 1 分 26 秒 | 40 | `09 video`（480×854，2.04s） |
| ④ | 首尾帧 · Wan 3.0 | 首帧 I-W + 尾帧 I-P | 同上 | 约 1 分 08 秒 | 15 | `10 video`（854×480，2.07s） |

- 网页积分 12075 → 11900，与四条合计 175 积分一致。上游 record 回查：多参考 `scene=happywan_prime_omni_ref_others`，`attachments` 含 image / video / audio；首尾帧 `scene=happywan_prime_frame_i2v` 与 `wan30_frame_i2v`，`attachments` 为两张 image（首帧 → 尾帧）、`size=origin`。
- 画布提交体与网页前端真实抓包字段一致（`model / rootModel / prompt / originPrompt / params / genMode / fpFrom`）；7 模型下拉、分辨率/时长选项、模型设置面板（已登录 · 网页积分）均与能力表一致；应用重启后免扫码直接可用（隐藏窗口会话持久化）。
- 观察与边界：
  - HappyWan Prime 首尾帧在首帧 16:9、尾帧 9:16 不一致时输出 480×854 竖版，Wan 3.0 同输入输出 854×480 横版——属上游行为，实际使用建议首尾帧用同比例图片。
  - 7 个模型中真机扣费验证 3 条路径（HappyWan Prime 多参考/首尾帧、Wan 3.0 首尾帧）；其余模型及 720p/1080p、长时长档位仅核对能力表与下拉选项，未真机扣费。
  - 仅限本机个人自用；网页改版或风控变化可能导致通道失效，需要跟随调整。
- 自动化检查：`test/video-capabilities.test.ts`、`test/dreamina-capabilities.test.ts`、`test/provider-preset-modality.test.ts`、`test/video-reference-validation.test.ts` 共 48 项通过；`tsc --noEmit -p tsconfig.node.json --composite false` 通过。
