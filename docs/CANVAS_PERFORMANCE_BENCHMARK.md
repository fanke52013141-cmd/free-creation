# 大画布 B0 基线与复验协议

工具只生成本地、无凭据的合成画布，不调用模型。测试驱动部署好的**未打包的 Electron production 或 QA 构建**，并验证 renderer 来自 `file://`。测试数据另存到每次启动新建的临时目录，旧项目不被读取。开发构建的本地已有授权开关仅用于未打包测试，发布包不生效；不使用 Windows 安装或发布流程。

## 运行

先在各自检出的提交上分别用 `npm run build:production` 构建，或均用 `npm run build:qa`。不要混用构建档位、刷新率、渲染环境或窗口/DPR，不要对两侧并行跑数。校验本地工具逻辑：

```sh
node --test scripts/test-canvas-perf-harness.cjs
```

一次短验收（只证明仪器和动作，不作优化比较）：

```sh
node scripts/benchmark-canvas-b0.cjs --app-root . --build production \
  --sizes 50,200 --scenarios sparse,star --repeat 1 --frames 48 \
  --expect-commit YOUR_COMMIT --out qa/canvas-b0/smoke.json
```

正式前后对照：固定同种机器、屏幕 1x 缩放、原生窗口 1280×800、固定种子、相同应用环境。每档每侧至少七个独立运行，依 ABBA 顺序交错各臂（例如四组 A/B/B/A，然后按预先声明的规则取等量重复）。以下命令每一组都用它，A 与 B 只更换 `--app-root`、`--expect-commit`、`--run-label` 与输出路径；按预先冻结的样本量、轮数和矩阵不能按结果删行。低帧率行若每动作不足 300 个实际 rAF 间隔（或可信事件低于投递数的 75%、driver 迟发 P95 超过一个目标周期），保留失败/探索性数据，然后双方提高相同 `--frames` 重测；不得插值或补零。

```sh
node scripts/benchmark-canvas-b0.cjs --app-root /path/to/built-revision \
  --build production --sizes 50,200,500,1000,1500,2000,3000,5000 \
  --scenarios sparse,dense,star,agent-flow --repeat 1 --frames 600 \
  --run-label A01 --expect-commit YOUR_COMMIT --out qa/canvas-b0/A01.json
node scripts/compare-canvas-tiers.cjs --baseline qa/canvas-b0/A01.json \
  --candidate qa/canvas-b0/B01.json --out qa/canvas-b0/comparison.json
```

比较脚本接受重复 `--baseline FILE` 与 `--candidate FILE`。短轮次允许检查报告结构，但不输出性能比；不同二进制、机器、构建模式、浮层位置、GPU 档位、可见场景、实际命中点和快照分别记录。相同快照不是指同节点数量：必须同固定种子、工作节点 ID/位置/类型、所有真实边、tldraw 绑定和内容散列。

## 场景与可比性

- 稀疏：文本、生图、视频、AI 对话和处理；约 0.33N 条数据边。
- 密集：混合节点，每个可接入文本的输入拼接最多 5 条不同的有效上游边，短中距离混排。
- 星型：一个中心文本节点实际扇出 N−1 条边，测试单枢纽路径，不与稀疏场景平均。
- Agent Flow 形态：实际 Agent、人工、审核、处理、状态机卡片和顺序/分支边；只测画布，不启动业务流程，不等于运行时性能。
- 所有规模保留这一拓扑同一开场前缀、视口与目标节点；其余内容在下方固定网格。保留实际可见卡 ID、挂载卡数量、休眠壳和正确的 `.data-edge-visible` SVG 计数，SVG DOM 数不等于当前窗口物理绘制面积。
- 三个动作由 Playwright 鼠标/CDP 输入 API 触发，默认按预定每 16.67ms 异步派发，并不等待上一条回执或下一帧；`--hz 30` 可固定另一个压力级，不能与 60Hz 混算。记录 driver 实际发出/回执/迟发、可信事件到达与真实 rAF 时间，事件合并或背压不会当作优化。输入时间不是渲染物理呈现时间。
- 必须真实命中卡片；滑动后节点对照卡不动；普通滚轮对两卡等量移动且不缩放；Ctrl+滚轮在实际画布 transform 中出现 ≥3.5 个百分点的缩放幅度，同时前后屏幕光标锚点误差在 5px 内；实际自动保存、打开重载都保留位移和图完整。无法成功触发的动作按失败记录，不当作 0ms。
- 开始时间是项目列表信任点击，截止首卡可交互与两次 rAF，包含真实文件读取。另记业务保存/读取往返及项目版本、持久图节点/边/记录数，不把“首次模型生成时间”混进 UI 性能。
- 每个动作报告原始 rAF 间隔、P50/P95/P99、最大停顿，计数 16.7/33.3/50ms 阈值，可信输入数、输入到下一 rAF 回调延迟、有效输入频率，以及支持时的浏览器长任务。Electron 进程工作集/峰值按进程类型抓取；不是 GPU VRAM。
- Linux Xvfb/SwiftShader 或明确 `--software-rendering` 与有硬件加速的结果分开展示，不能替代真实 Windows、GPU、4K 验收。可用 `--trace /tmp/trace-X` 查 Chromium input/Timeline/绘制，独立跑一次且压缩保存；trace 的性能数字不能与关闭 tracing 的数字混组。
- 若正式改动导致渲染内容更少或移动距离变化，首先核实是否只虚拟化了离屏内容。相同窗口实际动画取消、丢输入、缺边或渲染质量不等价，不能报告为速度收益。以行 A/B 逐项展示，不能跨规模和拓扑汇成未经定义的 “提升 10 倍”。

## 独立复现与限制

本脚本为独立 B0 工具，不替换现有 `npm run benchmark:canvas:tiers` 旧版 CLI 测试。仅当两个版本生产构建已经准备好、并已核对其代码和产物指纹时，才用相同 B0 工具交替驱动两个构建。短时稀疏试跑参数为 `--build production --scenarios sparse --repeat 1 --frames 48 --hz 30 --software-rendering --screenshots`，每轮指定不同输出目录，避免同名截图被复写。30Hz 是输入计划频率，非显示刷新率；`--frames` 实际指各动作计划发送的命令数，非采集帧数。

在每个真实用户可见场景，分别报告拖动/平移/缩放的逐项结果；不得把三个动作或不同节点规模平均后做倍数结论。严格性能目标（各动作 rAF P95 ≤20ms、P99 ≤33ms、真实输入至呈现 P95 ≤50ms）与比较试验样本有效性是两套独立判断。本脚本可测量可信输入送达至下一 rAF 回调，不能据此宣称输入至实际呈现达标。每动作帧数不足、实际输入数不到指令数的 75%、操作或保存重开失败、画面/动作失配时，此行不能用于正式比较。

每个矩阵分片需核对 `results` 与预设 `scenarioOrder × sizes × repetitions`；进程中断后按独立输出文件记录剩余分片，不要复写旧文件。比较前核对原始结果是否缺行、重试或硬件变化，审看同机截图和真实轨迹；仅看比较脚本的输出不构成验收。
