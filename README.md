# Free Creation（Canvas Studio）

本地单用户的 Electron 创作画布。React + TypeScript；工作流由有输入/输出契约的节点和节点流组成，可由画布或受控的外部 Agent 编排。

## 研发从这里开始

- [研发规范与验收指南](./docs/ENGINEERING_GUIDE.md)：按问题找现行规范、判断验收层级，以及处理数据、恢复和发布边界。
- [仓库工程约束](./AGENTS.md)：改代码之前读。 [UI 设计与验收入口](./docs/UI_DESIGN_GUIDE.md)／[节点 UI 统一规范](./docs/NODE_UI_STANDARD.md)／[单节点契约](./NODE_CONTRACT_SPEC.md)／[节点流规范](./docs/NODE_FLOW_SPEC.md)／[日志规范](./LOGGING_SPEC.md)。
- [画布原生 Agent Flow](./docs/AGENT_FLOW_SPEC.md)：画布建图、主控派发、协作、交付与审核；外部入口请从[接入文档地图](./docs/local-agent-access/README.md)和[使用指引](./docs/local-agent-access/EXTERNAL_AGENT_SKILL.md)开始。机器定义见[生成契约](./docs/local-agent-access/generated/contracts.json)；支持清单不等于全场景实测。
- [当前台账与未验收边界](./docs/BACKLOG.md)。[历史路线图](./ROADMAP.md)与[历史交接](./HANDOFF.md)只用于回看，不指挥当前开发。

## 本地开发

使用 `package.json` 固定的 pnpm；现有开发验收基线使用 Node 22，原生依赖须与锁文件的 Electron ABI 匹配。用独立数据根验证，不加载用户的真实项目、模型设置或凭据。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

| 要检查什么 | 命令 |
| --- | --- |
| 规范、接入、日志、类型 | `pnpm run verify:specs`、`pnpm run guard:agent-parity`、`pnpm run lint`、`pnpm run typecheck` |
| 本地测试 | `pnpm test`，或 `node scripts/run-vitest.cjs run --maxWorkers=1 --minWorkers=1 test/<用例>.test.ts` |
| 浏览器交互 / Electron 专项 | 浏览器用 `pnpm dev:browser`；Electron 自动化按专项先执行 `pnpm run build:qa`，用隔离夹具验证 |
| 综合检查 / 生产构建 | `pnpm run verify:checks` 记录失败与受阻依赖；`pnpm run verify` 是既有自用版综合验收；`pnpm build` 是类型检查与默认生产代码构建 |

浏览器夹具与 QA 构建不能当作原生 IPC、真实供应商、设备授权或安装验证。QA 会重建 `out/` 并包含测试入口，验收目录**不得作为生产文件发布**；需要另按生产构建及其入口检查流程生成。例行开发不运行发行流程。证据如何记录见[证据层级](./docs/ENGINEERING_GUIDE.md#3-工程命令与证据层级)和[已有分项复核](./docs/VERIFICATION_2026_12_13.md)。

### 安装包和发布（仅在另行确认的任务中处理）

Windows x64 安装包需要预先准备获准分发的 `build/bin/{ffmpeg,ffprobe,dreamina}.exe`。从可信发行记录单独提供 `build/bin/checksums.json`（或环境变量 `CANVAS_WINDOWS_TOOLS_MANIFEST` 指向清单）。结构为 `{"platform":"win32-x64","ffmpeg":{"version":"完整版本标识","sha256":"64位十六进制摘要"},"ffprobe":{...},"dreamina":{...}}`。三个条目均必填，摘要不能从不明待测文件自动信任。FFmpeg 与 FFprobe 的版本字段须一致。

发布负责人按需运行 `node scripts/check-windows-resources.cjs`；跨平台预检只核验 PE 架构、成对版本与摘要，不证明 Windows 本机可运行，不启动 Dreamina、不访问账号。`pnpm run build:win`、`pnpm run build:mac`、`pnpm run build:linux` 是打包入口；命令存在或构建成功不代表已验证这些平台的安装、授权或发行。

## 即梦（Dreamina）本机 CLI 通道

可选的本机供应商通道，使用 CLI 自身的 OAuth 登录，不需要在应用中填 Base URL 或 API Key。当前型号和限制以本项目的[型号定义](./src/shared/dreamina-models.ts)与应用实际能力探测为准；[历史接入方案](./docs/DREAMINA_CLI_ADAPTER_PLAN.md)不能代替现行白名单或供应商收据。

如需使用，请从供应商的官方安装指引安装与桌面系统匹配的 CLI，确认来源与版本；不以运行未检查的第三方安装脚本作为研发或验收前置。已有可信二进制不在 PATH 时可用 `CANVAS_STUDIO_DREAMINA_PATH` 指定。页面上的「登录即梦」和「检测本机 CLI」用于授权和查看连接状态，不应替用户确认登录或发起计费。

提交生成可能消耗供应商会员额度；本地失败或超时不能当作未提交，重做前先查原任务。验收默认用隔离替身，不用真实账号、密钥和额度替代测试。

## 资源库数据与 Git 边界

素材、库资产、项目及 SQLite 数据保存在应用数据根，不是代码仓库内容。默认目录由 Electron 用户数据位置决定（Windows 通常为 `%APPDATA%\canvas-studio\data\`）；清单、SQLite 与文件可能分开管理。代码提交或拉取不能替代数据迁移，也不要依赖 Git 忽略规则作为安全控制。

可用应用的资源库导入/导出迁移授权范围内的素材；完整本地备份做法、账号/设备绑定与凭据限制见[数据安全基线](./docs/ENGINEERING_GUIDE.md#4-持久化恢复与安全基线)。项目包不应含 API Key；带原素材的文件不能未经许可对外分发。
