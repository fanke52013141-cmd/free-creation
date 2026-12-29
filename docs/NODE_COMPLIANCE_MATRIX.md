# 节点合规矩阵

> status: active
> last-verified: 2026-12-29
> verification-scope: 当前注册契约和合规矩阵：可建/退役行、实际数量和端口文档门禁；仅当前候选具名单元/同进程回归，其余范围开放（见证据索引 gaps）。
> baseline-commit: 7bd85f6fcac3c97f111c35601c3564f141177ee8
> verification-evidence: [当前候选具名断言及缺口索引](spec-inventory.json)（旧凭据见索引 legacy）
> 早期审计基线：`f519ac3` · 2026-08-31。详细审计、连线关系和参考项目差异见 [NODE_PROTOCOL_AUDIT_2026_08_31.md](./NODE_PROTOCOL_AUDIT_2026_08_31.md)。

本表是节点契约索引。受 `test/compliance-matrix-doc.test.ts` 断言约束的常规开发注册口径：**34 个可创建节点**。新增或退役时由注册表校验此索引，不用表格行数代替运行时枚举，也不等同发布版、已配置模型或 Agent 可调度清单。`composite` 是内部固定版本载体，不是旧节点；在下方的兼容分类表单列，不能直接在新增节点菜单创建。结论“通过”仅表示表内契约核对，不宣称所有运行路径或供应商都已验收。

| 节点                      | 版本 | 输入端口（类型 / 基数）                                         | 输出端口（类型 / Schema）                                       | 执行与投影                               | 结论 |
| ------------------------- | ---- | --------------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------- | ---- |
| 文本 `text`               | 3    | `in-text` text / many                                           | `out-text` text                                                 | executor + projectOutputs                | 通过 |
| 图片资产 `image`          | 3    | 无                                                              | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片裁剪 `image-crop`     | 2    | `in-image` image / one / 必填                                   | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片拆分 `image-split`    | 3    | `in-image` image / one / 必填                                   | `out-image` image；`out-images` json `list.items@1`             | executor + projectOutputs                | 通过 |
| 图片生成 `image-gen`      | 3    | `in-images` image / many；`in-prompt` json `prompt.bundle@1`；`in-text` text / many                    | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 图片编辑 `image-edit`     | 2    | `in-image` image / one / 必填；`in-text` text / many            | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 网址节点 `website`        | 1    | 无                                                              | `out-website` json `website.link@1`                             | executor + projectOutputs（document）    | 通过 |
| 视频生成 `video`          | 7    | 图像、参考视频/音频、提示词包与文本；首尾帧取真实素材顺序和模型模式，不是额外图片端口                    | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 视频资产 `video-asset`    | 2    | 无                                                              | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 深度视频 `video-depth`    | 1    | `in-video` video / one / 必填                                   | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 白模视频 `video-clay`     | 1    | `in-video` video / one / 必填                                   | `out-video` video                                               | executor + projectOutputs                | 通过 |
| 轨道线 `timeline`         | 3    | `in-video` video / many；`in-audio` audio / many；`in-image` image / many；`in-items` json `list.items@1` / one（可选）；`in-subtitle` json `voice.subtitle@1` / many（可选） | `out-video` video（可选）                              | executor + projectOutputs                | 通过 |
| 视频取帧 `video-frame`    | 4    | `in-video` video / one / 必填                                   | `out-image` image                                               | executor + projectOutputs                | 通过 |
| 音视频截取 `video-clip` | 6 | `in-video` video / one；`in-audio` audio / one（同属 source-media，必须二选一） | `out-video` video（可选）；`out-audio` audio（可选）；`out-items` json `list.items@1`（多段时，按输入顺序） | executor + projectOutputs | 通过 |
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
| 分镜 `storyboard` | 1 | `in-json` json `storyboard.shots@1` / one；`in-text` text / one | `out-json` json `storyboard.shots@1`（完整分镜）；`out-items` json `list.items@1`（可选，逐镜首帧任务）；`out-text` text（可选摘要） | executor + projectOutputs（document） | 通过 |
| AI 处理 `ai-process`      | 1    | `in-text` text / many；`in-json` json `json.any@1` / one；`in-images` image / many（可选，需模型已验证图片输入） | `out-text` / `out-markdown` / `out-json json.any@1`（互斥）     | executor + projectOutputs                | 通过 |
| 循环 `iterate`            | 2    | `in-list` json `list.items@1` / one / 必填；各项独立执行，按输入顺序汇总      | `out-item` iteration（循环体）；`out-items` json `list.items@1` | executor + projectOutputs                | 通过 |

语音合成节点的后端配置（`props.config.backend`）决定动态端口：MiniMax（`minimax`）使用 `in-text`、`in-voice`（接收 `voice.profile@1`）；火山引擎（`volc`）使用 `in-text`、可选 `in-audio` 参考音频；本地 IndexTTS 2.5（`indextts`）使用 `in-text`、`in-audio` 参考音频克隆。三种通道都输出 `out-audio`，只有火山引擎在开启字幕时可选输出 `out-subtitle` (`voice.subtitle@1`)。

## 自动门禁

- `test/node-compliance.test.ts`：Active/Legacy 类型、executor、投影、版本、说明与创建菜单分类。
- `test/node-contract-snapshot.test.ts`：节点注册、端口命名、Schema 与关键契约快照；历史 `vocal-separate`、`video-audio` 继续保留读取兼容。
- `test/connection-matrix.test.ts`：端口类型兼容/拒绝矩阵和代表性工作流。
- `test/compliance-matrix-doc.test.ts`：本表每一行的「版本 / 端口 id」与注册契约逐行比对，并检查每个可创建节点都有一行；同时校验全文每一处「34 个可创建节点」计数、`creatable=false` 节点与「历史节点」表互相对应。
- `npm run verify`：本项目发布前的统一自动验证命令。

## C1 配置节点

以下节点已注册实际执行器和投影；任何 Agent 自动调度、控制与人工权限仍以当前 Agent Flow 规范及机器目录为准，不能从表中“已接入”推断所有场景。

| 节点                   | 版本 | 输入端口（类型 / 基数）                                                                                                                                     | 输出端口（类型 / Schema）                                  | 执行与投影                                | 结论                |
| ---------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------- | ------------------- |
| Agent `agent`          | 1    | `in-text` text / many；`in-json` json `json.any@1` / many；`in-image` image / many；`in-video` video / many；`in-audio` audio / many；`in-file` file / many | `out-text` text；`out-json` json `json.any@1`              | agentExecutor（main 可信任务宿主）+ projectAgentOutputs（权威任务资产） | C3 已接入 |
| 状态机 `state-machine` | 1    | `in-json` json `json.any@1` / many                                                                                                                          | `out-state` json `flow.state@1`                            | stateMachineExecutor（声明迁移推进）+ projectStateMachineOutputs（`flow.state@1`） | C3 已接入 |
| AI 审核 `ai-review`    | 1    | `in-text` text / many；`in-json` json `json.any@1` / many；`in-image` image / many；`in-video` video / many；`in-audio` audio / many；`in-file` file / many | `out-review` json `review.decision@1`；`out-feedback` text | reviewExecutor（main 固定版本审核）+ projectReviewOutputs（同一权威 ReviewDecision） | C3 已接入 |
| 人工任务 `human-task`  | 1    | `in-text` text / many（可选上下文）；`in-json` json `json.any@1` / many（可选上下文）                                                                          | `out-text` text；`out-json` json `json.any@1`；`out-image` image；`out-video` video | humanTaskExecutor 停等（未提交 skipped）+ projectHumanTaskOutputs（仅 completed 投影） | C4 已接入；composite 内按 AF-07 停等续跑（run-composite.ts，不再 fail-closed） |

## 历史节点

| 类型               | 状态    | 约束                                             |
| ------------------ | ------- | ------------------------------------------------ |
| `director` | Legacy | 仅保留历史类型标记和素材；没有卡片实现、端口、执行器或发布接口。 |
| `script`           | Legacy  | 可读取历史数据但 `creatable=false`。             |
| `composite`        | Internal | 由「保存节点 → 节点流」发布创建，不从面板新建。 |
| `video-audio`      | Legacy  | 提音已并入「视频截取」；保留历史读取与运行兼容。 |
| `vocal-separate`   | Legacy  | 人声提取已并入视频操作；保留历史读取与运行兼容。 |
| `group`、`compose` | Retired | 不注册、不创建、不参与连线。                     |

**导演台已下线**：不在创建菜单、节点目录或 Agent 接口中，也不再运行或发布。历史工程不会启动任何旧编辑器；素材文件和已有发布图像/视频不会被删除。视频白模与视频深度图仍为独立节点。
