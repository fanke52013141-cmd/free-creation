# Free Creation · 单外部 Agent 画布工作台候选

## 贯通路径

1. 打开工作台并启用本地 Agent 接入。选区规划要求源画布当前打开；运行已发布版本不要求打开源画布。
2. 用 `composite.planFromSelection` 和节点 ID 生成候选 manifest；核对建议的公开端口、内置输入、警告和阻塞项。规划只读，不能代替草稿保存或发布。
3. 复用 `composite.validate`、`composite.draft.save`、`composite.publish`，从 `composite.get` 读回固定版本。节点库模板和纯草稿仍不可直接执行。
4. CLI 与 MCP 通过同一注册目录发起执行；工作台探测必须通过才能接纳新的执行、重试或恢复，保留已有回执核对及费用、人工动作。
5. 执行结果以 `runId`、正式结算状态和公开输出端口为准。关闭工作台不应被解释成授权客户端启动应用。

## 同批改变

- 节点配置：核心节点的已登记字段可查询、预校验；其他类型、字段及供应商真实可用性不得从目录推定。视频与图片选项查询使用本地适配器规则，并非账户联通检查。
- 画布：同批图变更可引用新建节点来创建背景板；新增回读、行列排布与四类独立分页。对跨页数据仍应核对图版本。
- 兼容：保留既有操作 ID、旧请求默认值和已发布节点流版本。返回 Schema 有加性字段；严格客户端从同一构建更新目录。现有人工、计费、持久化与日志权威不变。

## 验收入口

- `node scripts/acceptance/agent-closed-workbench-transport.cjs`：无工作台时 CLI、MCP SDK/core 和独立协议客户端/full 都须拒绝且无任务或文件副作用。
- `node scripts/acceptance/agent-selection-published-flow-e2e.cjs`：在已构建、允许本地 Socket 的桌面环境，对有工作台情况使用零付费素材验收选区封装、发布、不同输入、固定版本、跨画布插回以及正式输出核对。
- Unit/contract 验收与真正 Electron + 本地 Socket 验收分开；没有桌面正向结果，不计为三入口完整通过。跨 Agent 同改一份草稿不在范围内。
