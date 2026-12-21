# 外部 Agent：运行整张画布

用途：把正在打开的画布作为一次运行，不是把节点 ID 清单分批交给 `node.execute`。不改变旧接口选择目标时最多 50 个 ID 的限制。

1. 打开目标画布，用 `graph.runPlan` 读取执行范围：`graphVersion`、`scopeHash`、`nodeCount`、`edgeCount`。预检不执行、不提交模型、不创建任务。
2. 调用 `graph.execute`，传目标 `projectId`、`expectedGraphVersion`、`expectedScopeHash`，并带幂等键。若画布内容已变动，重新预检，不复用旧范围。接口不接受节点 ID 清单，也不接受代替用户确认费用的字段。
3. 取得这一次执行的 `taskId`，用 `run.get` / `run.wait` 查询，或用 `run.cancel` 请求停止。网络或宿主回执不明时凭原请求键和任务 ID 查账，不另起一条运行。

整图复用画布现有的依赖调度、并发限额、循环和人工/费用确认机制。背景板、分组、装饰线不作为节点执行；由主 Agent 专管的节点不会被整图重复派发。任务一旦开始，不会把后续新加的节点临时并进来。运行结束后，不撤销已经保存的结果；已经交给供应商的请求能否撤回取决于原渠道。

确认费用或填写输入时，仍是原任务，可以用同一 ID 取消。若运行已把控制权交给独立的人工作业或子流程，父任务明确返回 `handed-off`，可附 `handoffNodeId`；这既不是整图完成，也不是取消了独立任务。需要在对应节点继续处理，本轮不新增自动恢复父任务的机制。

CLI 使用 `graph runPlan`、`graph execute`；MCP full 用 `graph_runPlan`、`graph_execute`，MCP core 可通过 `canvas_ops_call` 调用相同操作 ID。

## 验收入口

- 服务与执行器测试：`test/local-agent-canvas-whole-run.test.ts`、`test/agent-whole-canvas-engine.test.ts`、`test/local-agent-whole-canvas-contract.test.ts`。
- 关闭工作台的编译后传输测试：`node scripts/acceptance/agent-whole-canvas-closed-transport.cjs`（真实 CLI、MCP SDK core 和独立 MCP full stdio，不会尝试启动应用）。
- 开着工作台的原生验收：在可启动 Electron 且允许本地 Socket 的 QA 环境，构建 QA 后运行 `node scripts/acceptance/agent-whole-canvas-native-e2e.cjs`。脚本使用隔离项目、52 个本地节点以及输入等待，不请求付费模型。
