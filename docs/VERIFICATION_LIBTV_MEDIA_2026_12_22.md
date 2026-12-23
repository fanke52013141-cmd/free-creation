# 2026-12-22 Free Creation 媒体能力与节点流验收交接

基线：线上 main `66d52fbf804111221c0f1495606d110dfddeab79`（树 `269891d99443d1978d3aa3e08fbcb059ad7db9f2`）。此批是本地开发候选，不代表线上已合并或 Windows 安装包已发布。

## 范围与结论

- 导演台：物理删除专属渲染/工作室、专属执行器/发布实现、旧 QA 等 16 个文件及四项直接 3D 依赖。保留独立视频深度/白模、通用相机数据、历史迁移和旧收据安全收尾；不删除用户素材。历史类型只用于识别和拒绝，不注册可用节点。CLI/MCP 公开操作仍 208，活跃节点 34。
- 分镜首帧：分镜→循环→生图九镜，独立 PNG。保存结构模板不携带原项目媒体，手动绑参考图也保留重绑槽；未重新绑定不产生生成请求，GUI 和 Agent 保存入口一致。
- 音频：现有节点支持方舟 Audio 1.5 声音设计、参考音频配音；修正连接上游文字、Unicode 字数和配音指令额度。队列同连接峰值 2，4 个请求中第 4 个排队取消只提交前三个。模拟渠道，不验证真实生成质量/计费。
- 视频：方舟同项目、同连接、新鲜可溯源产物编辑与延长；任意导入视频不自动上传到第三方，也没有承诺任意区间原位重绘。多区间截取、拆图、取帧及裁剪结果可连下游。转接轨道线 v3 可按次序拼接 1–12 个当前项目视频片段，列表不能替代 Agent Flow 逐项冻结素材授权。
- 三条短节点流：`examples/short-media-flows` 收录可导入原件。实测 320×180 封面 PNG、去停顿 M4A 4.293 秒、1920×1080 的 2 秒字幕 MP4；两段逆序视频合成逐帧 12 蓝 + 6 红，保存重开一致。字幕测试用识别模型替身，实际 PCM、时间戳、FFmpeg、成片像素和落盘为真。4K 编号拼板真实 PNG 3840×2160。
- 未加入媒体增强、暂缓本地 LoRA/360 模型部署，未做付费生成或 Windows/Electron 原生全过程，已开启工作台下的正向原生 IPC 在云环境未能验证。

## 验收入口

实测 Chromium 138：`test-browser-director-retired.cjs`、`test-browser-workflow-inputs.cjs`、`test-browser-storyboard-frame-flow.cjs`，真实前端、模拟模型服务，不等同原生桌面。

专项测试：`test/short-media-flows-roundtrip.test.ts`、`test/libtv-media-crossnode.test.ts`、`test/ark-audio-node-flow.acceptance.test.ts`、`test/storyboard-template-bindings.test.ts`、`test/agent-flow-local-media-command.test.ts`、`test/agent-flow-local-media-graph.test.ts`、`test/agent-flow-short-ad-acceptance.test.ts` 等。合并后生成目录、连线快照、正式端口、资源归属和授权门禁同步校验。

本次复验中，跨 Agent Flow 的轨道线 v3 曾出现物理契约和受控权限契约不一致；修复后保留完整物理契约比对，并在主进程及 renderer 显式禁止画布专用列表授权。相关五组 76/76 通过。混合 jsdom/Node HTTP 测试的 AbortSignal 品牌不兼容，旧/新基线均可复现；仅修复测试夹具，保留并测实取消传播，不改生产网络逻辑。

### 集成验收记录

- 第一轮联合 23 套 553 项：542 项通过、11 项失败，全部归入轨道线权限契约或混合测试信号问题；修复后分别复跑 76/76 与 18/18，包含原失败场景并追加两条拒绝测试。原 23 套覆盖经分批复验已闭环（555 项；不是一次全库回归）。另节点 UI 与实际语音卡片回归 111/111。
- 最后一轮音频下载、4K 读取/解码失败诊断已补真实、脱敏事件；5 套 27/27 通过。完整 base→candidate 差异日志门禁、Agent access 208 ops / 34 nodes、553 protected files / 104 scopes、动作门禁 280 items 均通过。历史规范的时间警告未被隐藏。
- 三条真实 Chromium 前端验收脚本退出 0。节点流通过真实画布引擎、SQLite 和媒体文件验证，厂商与 ASR 推理用测试替身，不涉及实际付费。
