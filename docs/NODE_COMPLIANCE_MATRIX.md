# 节点合规矩阵

> status: active
> last-verified: 2026-12-13
> baseline-commit: fa54dd7d
> verification-evidence: [复核分工、证据与未通过项](./VERIFICATION_2026_12_13.md)
> 早期审计基线：`f519ac3` · 2026-08-31。详细审计、连线关系和参考项目差异见 [NODE_PROTOCOL_AUDIT_2026_08_31.md](./NODE_PROTOCOL_AUDIT_2026_08_31.md)。

本表是当前 **35 个可创建节点** 的发布前协议索引；主表 33 行（31 个常规可创建节点 + 2 个历史节点行 `video-audio`、`vocal-separate`，结论「退役」）与下方「C1 配置节点」表 4 行合计覆盖全部 35 个可创建节点。`composite`（节点流）为内部创建节点，只登记在「历史节点」表，不进入普通创建菜单。新增或修改节点前必须同步更新本表、`NODE_CONTRACT_SPEC.md`、契约快照与连线测试；历史节点仅为兼容读取，不进入创建菜单。表中「版本 / 端口 id」以及明确写出的端口类型、基数和 Schema 由 `test/compliance-matrix-doc.test.ts` 与注册契约逐行比对；全文所有「35 个可创建节点」计数、退役行结论与「历史节点」表均由该测试校验，写错、漏行或计数漂移会直接让测试变红。

| 节点                      | 版本 | 输入端口（类型 / 基数）                                         | 输出端口（类型 / Schema）                                       | 执行与投影                               | 结论 |
| ------------------------- | ---- | --------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------- | ---- |
| 文本 `text`               | 3    | `in-text` text / many                                           | `out-text` text                                                 | executor + projectOutputs                | 通过 |
| 图片资产 `image`          | 3    | 无                                                              | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片裁剪 `image-crop`     | 2    | `in-image` image / one / 必填                                   | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片拆分 `image-split`    | 3    | `in-image` image / one / 必填                                   | `out-image` image；`out-images` json `list.items@1`             | executor + projectOutputs                | 通过 |
| 图片生成 `image-gen`      | 3    | 图片单张/多参考图、提示词包 JSON、文本多输入                    | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片编辑 `image-edit`     | 2    | `in-image` image / one / 必填；`in-text` text / many            | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 网址节点 `website`        | 1    | 无                                                              | `out-website` json `website.link@1`                             | executor + projectOutputs（document）    | 通过 |
| 视频生成 `video`          | 7    | 首帧、尾帧、参考图/视频/音频、提示词包、文本                    | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 视频资产 `video-asset`    | 2    | 无                                                              | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 深度视频 `video-depth`    | 1    | `in-video` video / one / 必填                                   | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 白模视频 `video-clay`     | 1    | `in-video` video / one / 必填                                   | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 轨道线 `timeline`         | 2    | `in-video` video / many；`in-audio` audio / many；`in-image` image / many；`in-subtitle` json `voice.subtitle@1` / many（可选） | `out-video` video（可选）                              | executor + projectOutputs                | 通过 |
| 视频取帧 `video-frame`    | 4    | `in-video` video / one / 必填                                   | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 视频截取 `video-clip`     | 5    | `in-video` video / one / 必填                                   | `out-video` video（可选）；`out-audio` audio（可选）            | executor + projectOutputs                | 通过 |
| 视频提音 `video-audio`    | 4    | `in-video` video / one / 必填                                   | `out-audio` audio                                               | 历史兼容，不新建                         | 退役 |
| 人声分离 `vocal-separate` | 4    | `in-audio` audio / one / 必填                                   | `out-audio` audio（人声；伴奏另建独立音频资产节点）             | 历史兼容，不新建                         | 退役 |
| 音频资产 `audio`          | 3    | 无                                                              | `out-audio` audio                                               | executor + projectOutputs                | 通过 |
| 声音调整 `sound-adjust`   | 1    | `in-audio` audio / one；`in-video` video / one（二选一）        | `out-audio` audio（可选）；`out-video` video（可选）            | executor + projectOutputs                | 通过 |
| 去气口 `silence-trim`     | 1    | `in-audio` audio / one / 必填                                   | `out-audio` audio                                               | executor + projectOutputs                | 通过 |
| 语音转字幕 `asr-subtitle` | 1    | `in-audio` audio / one；`in-video` video / one（互斥二选一）    | `out-subtitle` json `voice.subtitle@1`；`out-text` text         | executor + projectOutputs                | 通过 |
| 文件 `file`               | 2    | 无                                                              | `out-file` file；`out-text` text（可选）                        | executor + projectOutputs                | 通过 |
| 语音合成 `speech`         | 4    | 文本 many；参考输入随供应商动态生成                             | 语音 audio；火山可选字幕时间轴                                  | executor + projectOutputs + resolvePorts | 通过 |
| 声音克隆 `tts`            | 4    | `in-audio` audio / one                                          | `out-json` json `voice.profile@1`                               | executor + projectOutputs                | 通过 |
| 音色设计 `voice-design`   | 1    | `in-text` text / many                                           | `out-audio` audio；`out-json` json `voice.profile@1`            | executor + projectOutputs                | 通过 |
| 对话 `chat`               | 1    | `in-text` text / many                                           | `out-text` text、`out-markdown` markdown                        | executor + projectOutputs                | 通过 |
| 处理 `processor`          | 1    | `in-value` any                                                  | `out-value` any                                                 | executor + projectOutputs                | 通过 |
| JSON `json`               | 1    | `in-json` json `json.any@1` / many；`in-text` text / one        | `out-json` json `json.any@1`                                    | executor + projectOutputs                | 通过 |
| 结构数据 `structured`     | 1    | `in-context` json `json.any@1` / many；`in-text` text / many    | 动态 `out-json`（实例 Schema）                                  | executor + projectOutputs + resolvePorts | 通过 |
| 代码 `code`               | 3    | `in-text` text / many；`in-json` json `json.any@1` / many       | 动态输出端口（实例声明）                                        | executor + projectOutputs + resolvePorts | 通过 |
| 分镜 `storyboard`         | 1    | `in-json` json `storyboard.shots@1` / one；`in-text` text / one | `out-json` json `storyboard.shots@1`；`out-text` text（可选）   | executor + projectOutputs                | 通过 |
| AI 处理 `ai-process`      | 1    | `in-text` text / many；`in-json` json `json.any@1` / one        | `out-text` / `out-markdown` / `out-json json.any@1`（互斥）     | executor + projectOutputs                | 通过 |
| 循环 `iterate`            | 2    | `in-list` json `list.items@1` / one / 必填；按顺序逐项运行      | `out-item` iteration（循环体）；`out-items` json `list.items@1` | executor + projectOutputs                | 通过 |
| 导演台 `director`         | 3    | 分镜 JSON、参考图多输入、机位 camera                            | 帧、预演视频、机位 camera、工程摘要                             | manual-publish + projectOutputs          | 通过 |

语音合成节点的后端配置（`props.config.backend`）决定动态端口：MiniMax（`minimax`）使用 `in-text`、`in-voice`（接收 `voice.profile@1`）；火山引擎（`volc`）使用 `in-text`、可选 `in-audio` 参考音频；本地 IndexTTS 2.5（`indextts`）使用 `in-text`、`in-audio` 参考音频克隆。三种通道都输出 `out-audio`，只有火山引擎在开启字幕时可选输出 `out-subtitle` (`voice.subtitle@1`)。

## 自动门禁

- `test/node-compliance.test.ts`：Active/Legacy 类型、executor、投影、版本、说明与创建菜单分类。
- `test/node-contract-snapshot.test.ts`：节点注册、端口命名、Schema 与关键契约快照；历史 `vocal-separate`、`video-audio` 继续保留读取兼容。
- `test/connection-matrix.test.ts`：端口类型兼容/拒绝矩阵和代表性工作流。
- `test/compliance-matrix-doc.test.ts`：本表每一行的「版本 / 端口 id」与注册契约逐行比对，并检查每个可创建节点都有一行；同时校验全文每一处「35 个可创建节点」计数、`creatable=false` 节点与「历史节点」表互相对应。
- `npm run verify`：本项目发布前的统一自动验证命令。

## C1 配置节点

C1 新增配置节点（2026-11-20 校准：三类节点自 C2/C3.x 起已接入真实执行器与权威投影，"执行待接入"为历史表述）：

| 节点                   | 版本 | 输入端口（类型 / 基数）                                                                                                                                     | 输出端口（类型 / Schema）                                  | 执行与投影                                | 结论                |
| ---------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- | ------------------- |
| Agent `agent`          | 1    | `in-text` text / many；`in-json` json `json.any@1` / many；`in-image` image / many；`in-video` video / many；`in-audio` audio / many；`in-file` file / many | `out-text` text；`out-json` json `json.any@1`              | agentExecutor（main 可信任务宿主）+ projectAgentOutputs（权威任务资产） | C3 已接入 |
| 状态机 `state-machine` | 1    | `in-json` json `json.any@1` / many                                                                                                                          | `out-state` json `flow.state@1`                            | stateMachineExecutor（声明迁移推进）+ projectStateMachineOutputs（`flow.state@1`） | C3 已接入 |
| AI 审核 `ai-review`    | 1    | `in-text` text / many；`in-json` json `json.any@1` / many；`in-image` image / many；`in-video` video / many；`in-audio` audio / many；`in-file` file / many | `out-review` json `review.decision@1`；`out-feedback` text | reviewExecutor（main 固定版本审核）+ projectReviewOutputs（同一权威 ReviewDecision） | C3 已接入 |
| 人工任务 `human-task`  | 1    | `in-text` text / many（可选上下文）；`in-json` json `json.any@1` / many（可选上下文）                                                                          | `out-text` text；`out-json` json `json.any@1`；`out-image` image；`out-video` video | humanTaskExecutor 停等（未提交 skipped）+ projectHumanTaskOutputs（仅 completed 投影） | C4 已接入；composite 内按 AF-07 停等续跑（run-composite.ts，不再 fail-closed） |

## 历史节点

| 类型               | 状态    | 约束                                             |
| ------------------ | ------- | ------------------------------------------------ |
| `script`           | Legacy  | 可读取历史数据但 `creatable=false`。             |
| `composite`        | Internal | 由「保存节点 → 节点流」发布创建，不从面板新建。 |
| `video-audio`      | Legacy  | 提音已并入「视频截取」；保留历史读取与运行兼容。 |
| `vocal-separate`   | Legacy  | 人声提取已并入视频操作；保留历史读取与运行兼容。 |
| `group`、`compose` | Retired | 不注册、不创建、不参与连线。                     |
