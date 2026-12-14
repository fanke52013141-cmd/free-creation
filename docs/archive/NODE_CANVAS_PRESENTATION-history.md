# 节点画布呈现 · 早期几何与实施计划存档

> status: historical
> last-verified: 2026-12-14
> 仅保留原始决定和当时的排期，数值、状态和“已完成”均不可直接作为现行实现依据。返回 [画布呈现现行规范](../NODE_CANVAS_PRESENTATION_SPEC.md) 与 [界面规范索引](../UI_DESIGN_GUIDE.md)。

## 3. 节点几何与视觉 token（强制）

> **2026-11-20 收敛声明**：本节 3.1/3.2 的几何 token 与骨架图是 v1 时代数值（260 高度、悬浮标题、底部色条、18px 端口），**已被 `NODE_UI_STANDARD.md` §22/§23 整体替代**（340×300、内嵌 36px 头部、无色条/切角、端口命中 24/核心 12/外移 24），几何真值源为 `src/renderer/src/canvas/node-ui-tokens.ts`。本节仅保留"token 必须集中在单一文件"的原则性要求与 `--side-panel-width: 420px` 等仍有效的条目。连线样式以 `NODE_UI_STANDARD.md` §2026-11-17 第 8 条与 §24 为准；高度算法以 §22 档位制为准（本文件旧 §6.2 连续高度模型废止）。

### 3.1 唯一 token（历史值存档，勿引用）

以下为 2026-09 历史存档值（**多数已失效**，现行值见 `node-ui-tokens.ts` / §22）：

### 3.3 生图 / 生成型节点专用骨架

生图、视频、配音、AI 处理等“编辑输入后执行”的节点使用同一纵向分配：

1. 已连接输入摘要；
2. 一行模型与核心参数；
3. 主提示词 / 正文编辑区，`flex: 1`，最小 `112px`；
4. 运行按钮固定在底部操作栏。

以生图为例：模型和画幅在第一行；参考图片使用上节的图片缩略卡；提示词区不再固定 `rows=3`，而是填满第 3 区；“生成图片”是唯一底部主按钮。种子、尺寸等低频参数进入右侧详情，不和主输入争抢高度。


### 6.1 状态模型

状态来自 `props.exec`、`meta.nodeRun`、`meta.nodeResult` 与输入契约校验，不从按钮文本、图片是否存在或 CSS 颜色猜测。最低视觉状态如下：

| 状态 | 卡片表现 | 内容区行为 |
| --- | --- | --- |
| idle / ready | 标题状态点中性 / 可运行色；不抢占内容。 | 保留最近有效输入预览。 |
| running | 标题状态点与执行遮罩；遮罩显示动作和可理解进度。 | 禁止重复执行，允许查看已持久化旧结果。 |
| success | 状态点成功色；新结果在结果区置顶并显示生成时间。 | 输出端口标记可用。 |
| failed | 状态点错误色；摘要显示可操作原因、重试入口。 | 不清除上一次成功结果；新的失败不得伪装成输出。 |
| blocked | 缺少必填输入 / 不兼容配置。 | 标出缺失端口，并给出“连接输入 / 打开设置”动作。 |

> **2026-11-20 校准**：`props.exec` 现为 **8 态**（idle/pending/queued/running/success/failed/cancelled/cached，含中文标签与卡头灯色全集）；blocked 属 readiness 通道不进 exec。现行口径以 `NODE_UI_STANDARD.md` §24.3 为准，本表为 v1 最低视觉状态的历史语义。


## 7. 实现收口与测试门禁

### P0 — 几何与关系正确性（阻断视觉回归）

1. 引入 `SelectionGeometry`，删除 tldraw 句柄 CSS transform 偏移，修复 U-01。
2. 将 `GroupOutlineLayer`、批量柄与未来的视觉控制点共用同一屏幕坐标函数。
3. 从现有同构 `batchConnectionFromSelection` 拆出 `planConnectionsFromSelection`：保持同构逻辑不回归，并补异构连接计划与原子提交。
4. 将当前两份 CSS 中的节点几何规则归并到唯一 token / 基础组件，清理同属性覆盖。
5. 补自动测试：四个角在 50%、100%、200% zoom 及 group 嵌套下均在选框外 6px；text + image 拖至生图生成两条正确边；任一计划失败时边数不变。

### P1 — 节点内输入呈现与生成型骨架

1. 实现共享 `resolveConnectedInputs` / `ConnectedInputPreview`，先落地 image、text、json、audio、video renderer。
2. 生图接入共享引用预览，删除其私有的上游图扫描 / 专用小标签呈现；在不改变端口和执行器前提下调整为底部生成按钮 + 弹性提示词区。
3. 将 `AppSelect` 设为所有节点下拉唯一入口，补深浅色、hover、focus、disabled、长文案与键盘验收。
4. 补视觉截图门禁：`1708×879`、深浅主题、无连接 / 一连接 / 多连接、生图输入已满 4 张。

### P2 — 状态和动态布局

1. 将自动扩容阈值、最大高度、集合内部滚动边界抽为 token / helper。
2. 为拆分、分镜板、视频、图片修改、生图结果分别编写动态内容基准用例。
3. 状态组件统一接入 `idle/running/success/failed/blocked`，禁止 Body 自行发明“可运行”“已完成”等独立标签。

### P3 — 人工验收与发布

1. 桌面端用真实本地图片、文本、视频验证输入预览与批量连接；浏览器 mock 只验证布局和关系计划。
2. 用 50% / 63% / 100% / 150% / 200% 缩放，单选、多选、组、嵌套组、拖动、撤销逐项截图比对。
3. 执行 `npm run typecheck`、`npm run test`、`npm run test:browser-ui`、`npm run build`；涉及端口 / Schema / capability 时另执行 `npm run agent:generate` 和完整 `npm run verify`。
4. 在 `docs/DESKTOP_ACCEPTANCE_CHECKLIST.md` 增加本规范的 P0–P3 人工路径，完成后再把本文状态改为“强制规范”。

