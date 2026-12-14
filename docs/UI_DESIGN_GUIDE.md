# Free Creation 界面规范索引

> status: active
> last-verified: 2026-12-14
> baseline-commit: 1f87e5a2
> verification-scope: 规范与真实渲染入口的分工、旧稿引用和证据边界；不是整站复验或发布签字。

这是查找规范的入口，不另立一套视觉风格。新增或优化界面应先用现有公共组件、设计令牌和业务入口，保持 Studio Dark Minimalism。截图、设计候选和既往实现可用于对照，不能替代下表的现行规则；看到代码与规范不符时，登记实现偏差，不直接把偏差升格成规范。

| 要解决的问题 | 现行入口 | 主要实现锚点 |
| --- | --- | --- |
| 画布卡片、交互归属、节点几何、线宽与全局浮层数值 | [节点 UI 统一规范](./NODE_UI_STANDARD.md)；数值取 §27，专项尺寸见逐节点例外 | `canvas/node-ui-tokens.ts`、`canvas/edge-geometry.ts`、`canvas/node-visual-system.css` |
| 选择、分组、连线和画布设置字段 | [节点画布呈现与关系交互](./NODE_CANVAS_PRESENTATION_SPEC.md)；卡片几何仍读节点 UI §27 | `canvas/graph.ts`、`canvas/GroupOutlineLayer.tsx`、`assets/app.css` |
| 输入引用条、来源、完整值预览 | [节点引用呈现](./NODE_REFERENCE_SPEC.md)；只有契约解析到的真实值可展示 | `ConnectedInputPreview`、公共引用浮层、画布契约读取器 |
| 加载遮罩和预计进度 | [加载动效与进度](./GENERATION_LOADING.md)，是否成功以任务结果为准 | `StarDustField.tsx`、`GenerationLoadingOverlay.tsx` |
| 详情侧栏、页签、概览区 | [节点详情侧栏](./NODE_OVERVIEW_PANEL_STANDARD.md) | `canvas/NodeContractPanel.tsx` |
| 表格节点的宽高、列和手动/自动模式 | [分镜板表格](./STORYBOARD_TABLE_STANDARD.md)，仅分镜板使用该例外 | `STORYBOARD_UI`、`NodeCardView` 中的分镜板测量分支 |
| 暗色材质和应用级主操作 | [整体 UI 颜色](./UI_DARK_COLOR_STANDARD.md) | `assets/ui-foundation.css` |
| 分类、一类节点的各个身份色、图标 | [节点色板](./NODE_COLOR_SPEC.md)、[图标规范](./UI_ICON_SYSTEM.md)；运行状态、连线和选中态不是身份色 | `NODE_ACCENTS`、`PALETTE_CATEGORY_META`、`Icon.tsx` |
| 模态壳、按钮、层级、键盘与焦点 | [弹窗统一规范](./UI_MODAL_STANDARD.md) | `ModalShell.tsx`、`modal-btn.ts`、`modal-shell.css` |
| 下拉、正文滚动、窄窗和可点性 | [节点 UI 统一规范](./NODE_UI_STANDARD.md) 的控件与全站交互回归；弹窗内叠层再看弹窗规范 | `AppSelect.tsx`、`ui-foundation.css`、`scrollbars.css` |
| 节点流版本、运行记录和交付事实如何展示 | UI 层仍用上述规范；业务判据以 [节点流规范](./NODE_FLOW_SPEC.md) 和 [节点输入输出契约](../NODE_CONTRACT_SPEC.md) 为准 | 节点流编辑页、运行详情和共享契约 |

- 旧 [节点 UI 决定记录](./NODE_UI_SPEC.md)、[卡片历史章节](./archive/NODE_UI_STANDARD-history.md)、[早期整体优化方案](../UI_PLAN.md) 和 [视觉样例及候选令牌](../design/2026-11-node-visual-v2/DESIGN.md) 只供追溯。旧决定若未转入现行入口，不作为新实现依据。
- 普通选择器用 `AppSelect`：显示值左对齐，展开箭头贴控件右侧；展开层默认相对触发器向下且左缘对齐，实际空间不足时避让。右侧箭头与菜单定位是两件事。
- 全局默认隐藏滚动条但保留滚动。完整资源库页面的资源区是已登记专项例外，范围见节点 UI §6；不套用到画布抽屉、节点内、弹窗或时间轴。

## 交付验收

1. 以同一合成数据在 1440×900、1366×768 和 1024×650 验证受影响的页面和可触发状态。适用时另测最小有效节点尺寸、缩放、长中文/英文标签、加载/禁用/错误和空数据。不要把宿主未提供的视口、主题或交互当成已覆盖。
2. 逐一实际点击触发、切换、确认、取消、关闭、重开；核位置的中心与内侧命中点、窗沿菜单、最后一个选项是否可滚到并选中、Escape 是否只退一层、焦点是否返回。核对界面之后的真实状态、保存/回执或请求次数。可见、DOM 存在、代码阅读不代替真实命中。
3. 证据按层级记录：规范/静态门禁（[十二月十三日复核](./VERIFICATION_2026_12_13.md)）；真实浏览器+模拟边界；原生 Electron 及系统级操作；实际产品数据与供应商。标注编译版本、数据/宿主替身、视口、失败和未执行项。截图和静态守卫不能替代输入与状态回执。
4. 页面不新增功能、不改布局风格也可能破坏操作。只有复用了已存在的业务写入并保持回执时，才可把变更视作纯呈现；业务变化仍按 [三入口一致性规范](../AGENT_PARITY_SPEC.md) 验收。在开发阶段，不把安装、发布或实付作为已完成证据。
