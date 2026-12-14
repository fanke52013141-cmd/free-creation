# canvas-studio

An Electron application with React and TypeScript

## Architecture Rules

- [Skill Agent 上线与独立验证备注](./docs/RELEASE_SKILL_AGENT_2026_10_25.md) — 安装/绑定、自动输入输出、独立验证结果和支持边界。

- [本地开发最新交接](./docs/HANDOFF_2026_10_24_LOCAL_DEVELOPMENT.md) — 已完成、待验收、待开发、最新验证与下一包入口；当前接续优先阅读。
- [本地功能开发优先级](./docs/LOCAL_FUNCTION_DEVELOPMENT_2026_10_24.md) — 节点编辑、执行、停止、异常恢复与诊断排障；本地使用不以前置安装第三方客户端为条件。
- [画布原生 Agent Flow](./docs/AGENT_FLOW_SPEC.md) 已实现画布建图、主控派发、专业节点与交付审核。现行支持边界见[开发台账](./docs/BACKLOG.md)，程序接入以[机器契约](./docs/local-agent-access/generated/contracts.json)为准；已有实现不等于全部场景已实机验收。
- [本地外部 Agent 接入方案](./docs/local-agent-access/README.md) — 整体规范、节点目标清单、同步门禁和实施计划；实际支持以交付台账为准。
- [本地 Agent 项目操作台账](./docs/local-agent-access/06-a1-1-desktop-projects.md) — 本机 CLI/MCP、项目打开、活动画布保存/导出和名称更新；实际验证与限制以台账为准。
- [本地 Agent 查询与后续路线](./docs/local-agent-access/08-a1-4-read-only-queries.md) — A1.4首包的模型/资源库/任务/诊断查询及后续分期；以台账验证记录为准。
- [Logging and diagnostics specification](./LOGGING_SPEC.md) — required impact assessment for every feature change, with implementation plan and coverage checklist.
- [Node input/output contract specification](./NODE_CONTRACT_SPEC.md) — required reading before adding or changing a node.
- [Development roadmap](./ROADMAP.md) — recommended implementation order and acceptance criteria.
- [Engineering handoff](./HANDOFF.md) — current architecture, known risks, and release checklist.
- Node contracts are validated when registered; incomplete port definitions fail fast instead of entering the canvas.

## Recommended IDE Setup

- [VSCode](https://code.visualstudio.com/) + [ESLint](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint) + [Prettier](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode)

## Project Setup

### Install

```bash
$ pnpm install
```

### Development

```bash
$ pnpm dev
```

### Build

- `pnpm build`：类型检查与生产构建。正式主进程仅保留 `index`、`local-agent` 两个入口，构建后检查两个 preload、两个渲染入口及 QA 隔离。
- `pnpm run build:qa`：需要运行仓库自带 Electron 专项时先执行，额外生成 7 个测试入口。它会重建 `out/`；验收后重新执行 `pnpm build`，不要把验收目录直接发布。
- `pnpm run verify:checks`：当前版本完整检查。独立失败不阻止后续测试；缺失 QA 构建时显式标记依赖项受阻。参见[复核、版本与环境边界](./docs/VERIFICATION_2026_12_13.md)。
- Windows x64 安装包需要预先准备获准分发的 `build/bin/{ffmpeg,ffprobe,dreamina}.exe`。从可信发行记录单独提供 `build/bin/checksums.json`（或环境变量 `CANVAS_WINDOWS_TOOLS_MANIFEST` 指向清单）。结构为 `{"platform":"win32-x64","ffmpeg":{"version":"完整版本标识","sha256":"64位十六进制摘要"},"ffprobe":{...},"dreamina":{...}}`。三个条目均必填，摘要不能从不明待测文件自动信任。FFmpeg 与 FFprobe 版本取各自 `-version` 输出中 `version` 后第一个字段且两者须一致。Windows 本机复测两项版本，跨平台只校验 PE 架构、成对版本与摘要；不启动 Dreamina、不访问账号。运行 `node scripts/check-windows-resources.cjs` 预检，打包后再次核对随包副本。

```bash
# For windows
$ pnpm build:win

# For macOS
$ pnpm build:mac

# For Linux
$ pnpm build:linux
```

## 即梦（Dreamina）本机 CLI 通道

即梦是**可选**的本机 CLI 供应商：不需要 Base URL 或 API Key，凭据是本机的 OAuth 登录态，按即梦会员额度计费。
它提供文生图、图生图、提示词生视频、首帧视频、首尾帧视频、参考生视频六项能力，全部落在既有的「生图」与「视频生成」节点上（不新增节点、不改变端口契约）。

### 1. 安装 CLI（每台机器一次）

Windows 请用 **Git Bash** 执行，不要用 WSL——WSL 里装出来的是 Linux 二进制，桌面端调不到：

```bash
curl -s https://jimeng.jianying.com/cli | bash
```

默认安装到 `~/bin/dreamina`（Windows 为 `%USERPROFILE%\bin\dreamina.exe`），并写入用户 PATH。
若安装在别的路径，用环境变量指定，避免依赖 PATH：

```bash
CANVAS_STUDIO_DREAMINA_PATH=D:\tools\dreamina.exe
```

### 2. 登录（每台机器一次，可在应用内完成）

推荐在应用里完成：设置 → 模型供应商 → 新建「即梦（本机 CLI）」→ 点 **「登录即梦」**。

应用会执行 `dreamina login --headless` 并**自动打开浏览器**，你只需在页面上确认授权；面板每 2.5 秒检查一次结果，成功后自动刷新登录状态。应用不接触任何 token，登录态由 CLI 自己持久化在本机。

如果浏览器没有自动打开（或被系统拦截），面板会显示授权链接与设备码，可点「复制链接」手动打开。也可以在终端完成同样的流程：

```bash
dreamina login
```

登录态会持久化在本机，之后无需重复登录；只有过期或换机器时才需要再做一次。

检查登录是否有效：

```bash
dreamina user_credit
```

返回包含 `total_credit`、`vip_level` 的 JSON 即为已登录；若提示「未检测到有效登录态」，重新点「登录即梦」或执行 `dreamina login` 即可。

### 3. 在应用里启用

设置 → 模型供应商 → 新建 → 选择「即梦（本机 CLI）」→ 点「登录即梦」完成授权 → 点「检测本机 CLI」。
面板会显示 CLI 版本、登录状态与剩余额度，无需填写 Base URL / API Key。

### 4. 支持范围与使用注意

**可用模型（白名单，其余型号已彻底禁用）**

| 类别 | 允许                                                                       | 已禁用                                                                |
| ---- | -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 图片 | `5.0`、`5.0Pro`                                                            | `3.0`、`3.1`、`4.0`、`4.1`、`4.5`、`4.6`、`4.7`                       |
| 视频 | `seedance2.5`、`seedance2.0_vip`、`seedance2.0fast_vip`、`seedance2.0mini` | `seedance2.0`、`seedance2.0fast`、`seedance1.5pro`、`seedance1.0fast` |

"禁用"的意思是**三层同时生效**：新建实例不预置、保存时自动移除、历史项目执行前直接拒绝并提示可用清单。
禁用原因是实测：`seedance2.0fast` / `seedance2.0` 提交后排队数十万、数小时不前进，表现就是"一直卡住"；其余型号随产品收敛一并下线。

**其他注意**

- 每次生成消耗**即梦会员额度**（不是 API 计费），提交即扣费，失败重试前请先核对任务。
- 部分模型首次使用需要在即梦 Web 端先用它生成一次，否则会返回「合规确认」提示。
- 分辨率与时长在节点上可选，默认停在最省成本的档位；部分模型有硬下限（图片最低 2k；`seedance2.0_vip` 才有 4k，其余视频仅 720p）。
- 完整协议、能力表与限制见 [即梦 CLI 接入方案](./docs/DREAMINA_CLI_ADAPTER_PLAN.md)。

## 资源库数据与 Git 边界

资源库（图片/素材资产，含批量导入的姿势/服装模板图）保存在**应用数据目录**，不在仓库内：
Windows 为 `%APPDATA%\canvas-studio\data\`（SQLite `app.db` + 内容寻址文件 `library/blobs/<sha256>`）。

因此 **git 提交 / 克隆 / 推送不包含、也不会上传任何资源库资产**（`.gitignore` 已忽略 `canvas-studio/data/`、`qa/` 等运行时产物）。批量下载到本地磁盘的素材（如 `D:\pose-ingest\`）同样在仓库之外。

换机迁移请随应用数据目录整体拷贝，或使用应用内「资源库 → 导出 / 导入 `.canvaslib` 资产包」。注意：导出的资产包含原素材版权内容，仅限本地个人使用，勿对外分发。
