# 弹窗统一规范 · 2026-11-21 审计与迁移记录

> status: historical
> last-verified: 2026-12-14
> 以下原文存档用于追溯。当时的数量、文案、设计示例与全量迁移结论不等于当前版本验证；尤其不能照搬历史“物理删除节点流及版本”的文案。现行规则见 [弹窗统一规范](../UI_MODAL_STANDARD.md)。

## 0. 现状问题（为什么要统一）

对 `src/renderer/src` 全量扫描 + 真实 CSS 逐弹窗截图后，确认以下混乱现状：

| 维度 | 现状 | 问题 |
|---|---|---|
| 遮罩 | **8 种**：0.45 / 0.48 / 0.6 / 0.62 / 0.66 / 0.72 / 0.75 / 0.78，blur 0/6/12/14/28px 五档 | 同一应用遮罩深浅不一，弹窗"层级感"无章法 |
| 容器底色 | **5 套**：`--bg` / `--card` / `--panel` / 写死 `#151922` / chat 自有 obsidian 色板 | 视觉家族感断裂 |
| 圆角 | **4 种**：10 / 12 / 14 / 16px | 无基准 |
| 标题 | **5 种字号** 13–17px、600/700 混用、左对齐/居中混用、有无眉题不统一 | 信息层级不一致 |
| 关闭按钮 | **4 种做法**：28×28 图标钮 / 13–18px 随手写 Icon / 文字「×」字符（模型管理）/ 文字「关闭」float:right（技能说明）；另有 **9 个弹窗完全没有关闭按钮** | 用户抱怨最直接的点 |
| 底部按钮 | 居中 / 右对齐 / 有无分隔线 / 有无底色混用；按钮顺序有两套（取消左右位置不固定） | 操作动线不统一 |
| z-index | **6 层无规律**：900 / 1200 / 2700 / 10000 / 12000 / 13000 | 层级不可预测 |
| 实现方式 | React Portal div、原生 `<dialog>`、底部 sheet 三种范式并存 | 维护成本高 |
| 文案 | 「确定/OK」含糊词、按钮动宾缺失（如「解封并预览」之后主按钮变「确认导入」语义跳跃）、部分弹窗无标题 | 表达不清 |

---


### 7.1 本轮整改对照表（已改代码，2026-11-21）

| 位置 | 原文案（问题） | 新文案 |
|---|---|---|
| CanvasSidePanel 删除节点流 | 「将**物理删除**全部发布版本与草稿…当前没有**画布实例**或**嵌套引用**」（开发者簿记信息） | 「它的全部历史版本和草稿都会被删除，无法恢复。」 |
| 同上 toast | 「仍被 3 个**画布实例**…**嵌套引用** 使用。请先移除引用。」 | 「它还在被 3 个项目正在用它…使用。请先在画布里删掉用到它的节点，再回来删除。」 |
| 升级弹窗 issue 列表 | `<code>[PORT_MISSING]</code> graph.edges.xxx: 内部连线引用了不存在的**端口**`（错误日志直出） | 只显示人话：「有一根连线连到了不存在的连接点，请把这根连线删掉后再试」 |
| 升级弹窗标题/按钮 | 「升级节点流**实例**」「**预检**中…」「**预检**通过，现有连线兼容」 | 「升级节点流」「正在检查…」「检查通过，可以直接升级」 |
| 重置任务（agentFlow） | 「将清除该节点的**状态机实例**与**待应用事件**，回到初始阶段」 | 「会清空这个任务当前的执行进度，从头开始。已经生成过的结果不会丢失。」 |
| 加入画布（资源） | 「**预览复用内容**…**配方**生成提示词文本，模型参数仅供参考」 | 「确认加入画布？将创建 N 个节点、复制 N 个文件；不会自动连线，也不会自动开始生成。」 |
| 外部敏感操作 | 默认标题「外部敏感操作」、正文一句话带过 | 「外部 Agent 请求敏感操作」+「…请看完说明后决定是否允许」 |
| 密钥包导入 | 「**解封**并预览」「**签发**」「包 ID xx · **设备摘要**」「20–256 **字节**」 | 「验证密码并查看内容」「来自设备 xx」「至少 20 个英文字符（或 7 个汉字）」 |
| 恢复副本裁决 | 「当前**磁盘**版本会备份为 **.bak 可回退**」 | 「现在这份版本会先自动备份一份，随时可以找回」（按钮文字保持不动，主进程依赖） |

### 7.2 待产品裁决（本轮未动）

- 模型管理删除连接的「**旧功能绑定**」：语义涉及旧版功能回退行为，需要确认删除后实际表现再改写（目前照抄原文，避免写错误导用户）。


## 8. 实现架构（`ModalShell` 已完成全量迁移）

统一壳组件 `components/ModalShell.tsx`（Portal 渲染，支持 `s | m | l | xl | fullscreen` 档位、`headerActions`、`footerLeft`、`hideHeader`、`flush` 正文及 `confirm` 叠层变体）配合 `components/modal-btn.ts` 与 `assets/modal-shell.css` 已落地：

```tsx
<ModalShell
  size="s|m|l|xl"            // 尺寸档位（另有 fullscreen 供节点流全屏编辑页使用）
  title="删除项目"            // 必填（含 aria-labelledby）
  eyebrow="PROJECT"          // 可选眉题
  icon="warning"             // 可选语义图标
  danger                     // 危险态（使用警示图标和明确的按钮文字）
  onClose={fn}               // 渲染右上关闭钮 + Esc + 遮罩点击
  footer={<ModalActions cancel primary="删除" danger />}
>…正文…</ModalShell>
```

- `ConfirmDialog` 已封装为 `ModalShell size="s"`（`--z-confirm` 层级，保留 `useConfirmStore` Promise API 不变）；
- 原生 `<dialog>`（`WorkflowInputDialog` / `InputsDialog`）、`library-form`、`composite-modal`、`gw` 模型管理家族、`project-create` 及各 XL 工作台共 **31 个弹窗面**已全部迁入统一壳；
- 历史退役壳选择器（如 `.confirm-*` / `.gw-mask` / `.library-form-mask`）待后续配合静态样式检查工具清理，不影响现行渲染。

## 9. 改造映射总表（30 面 → 4 壳 + 1 sheet）

| 弹窗 | 现壳 | 目标 |
|---|---|---|
| ConfirmDialog（30 个调用点） | confirm 自有 | ModalShell S（保留 store API） |
| 新建项目/工作台节点设置 | project-create | ModalShell M |
| 复制项目 | project-clone（内联） | ModalShell S/M |
| 恢复副本裁决 | inline 卡片 | ModalShell S（danger 语义） |
| 补充运行输入 ×2 | 原生 dialog | ModalShell M |
| 保存节点 / 编辑名称 / 加入画布 / 新建资源 / 编辑分类 | library-form 壳 | ModalShell M/L |
| 升级实例 / 另存新版本 | composite-modal | ModalShell M |
| 历史版本 | nf-sheet | ModalSheet（保留 sheet 形态，套用新 header 规范） |
| 模型供应商 / 模型管理 | gw-panel | ModalShell L |
| 密钥包 ×3 | gw-transfer | ModalShell M |
| 媒体预览 / lightbox | media-preview | 保留零 chrome 形态（预览类豁免，仅统一遮罩） |
| AI 对话 / 3D 预演台 / P图 / 视频操作 / 轨道线 | 各自工作台 | ModalShell XL 外壳（标题栏+关闭统一，工作区保留） |
| 技能说明 | skill-help | ModalShell M（补标题栏） |

