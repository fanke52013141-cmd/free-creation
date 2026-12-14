# 项目、命令与协作运行的一致性修复（2026-12-13）

## 入口及兼容

不增加业务操作、节点或权限。GUI 继续经主进程项目仓储、命令账本和同一 Agent 宿主执行；CLI 与 MCP 共用 registry、LocalAccessService 与桌面桥，不增加第二套执行器。早期能力矩阵仍为历史记录；[机器契约](generated/contracts.json) 为当前入口。

- `flowAgent.pause` / `flowAgent.stop` 可选 `expectedTaskId`。有值时只有同项目、同节点、同一任务才能同步控制；不匹配返回 `RESUME_CONFLICT`。不传仍按原语义作用于当前任务。等待宿主的 run 只豁免本节点的控制，普通写入、跨节点控制、全局切换和模型预检仍不可越过。建议自动化调用先 inspect 并携带预期编号。
- `flowAgent.run` 按顺序原样返回最多 128 个固定引用；不再静默截断为 64 个。大于 128 个拒绝，不能对不确定任务自动重发。客户端、服务端按同一预算等待（最多 3,600,000 ms 活动时间 + 330,000 ms 确认及传输）；`run.wait` 省略时与默认 30 秒轮询一致，再加 30 秒传输余量。`flowAgent.cooperate` 的元数据统一为 `possible`，因为 discuss 可能调用模型，备注本身不新增调用。
- `node.execute` 的失败信封可选 `error.taskId`。任务行和待对账编号在桌面派发前一并提交。若响应丢失，用**相同幂等键和参数**重取回执，再以 `run.get` 查询；不要换键盲目重发。原有 operationVersion=1 与 apiVersion=1 均保留；旧客户端若严格拒绝新增响应字段或只接受 64 项引用，请与桌面同步升级。
- `flow.command.reconcile` 核对结果与发布权限分离。只有命令、租约、输入指纹及端口均核实的本地处理器允许在超时/停止后终结占用；不发布旧结果。不确定的已受理供应商命令继续保留待核对。启动时未准入且无历史执行或供应商任务证据的内部命令转 `skipped/FLOW_NOT_STARTED`；外部命令仍需显式放弃。接单 60 秒与执行截止时间分开，授予前与准入前仍做全图验证；仅结算阶段允许未连线、非授权范围、非输入文本卡的纯标题修改。旧命令缺失结算指纹时继续严格验证。
- `project.delete.precheck` / `project.delete` 与桌面删除复用运行、恢复副本和写锁守卫，外部仍拒绝当前打开的项目，并在写锁内再次核实版本、影响令牌及有效期。删除只清项目专属任务、图历史、媒体索引、运行/发布记录和项目使用关系；共享资产、能力定义、模型设置及有时限的防重放回执不连带清除。目录先隔离，数据库失败时还原；已提交但文件占用时在下次桌面启动重试，不再次删除现用目录。删除是应用层移除，不承诺物理介质擦除。
- `history.recovery.resolve` 与 GUI 恢复只读取身份、v1 版本、图结构和画布结构有效的副本。在数据库提交前直接读回晋升后的主文件，不以 .bak 回退代替成功；拒绝或失败时保留副本。跨项目拆分与归档保留原文件及原有效备份，依据同一数据库事务中的令牌区分“已提交待清理”和“需还原”。主文件以原子替换方式保存，监听目录过滤到目标文件；仅当前项目、当前打开代次接纳自写回执。
- SQLite M38 新增 flow_commands 的 `settlement_revision`、`ever_admitted` 和项目恢复标记表 `project_batch_commits`、`project_deletions`。已有行保留准入信息，空指纹维持旧校验。升级前备份数据根目录；若回退应用，应一并恢复匹配版本的数据库和项目目录，不在新库上运行旧版。

## 证据和边界

- `test/agent-flow-coordinator.test.ts`：A 停止后 B 立即启动，A 迟到成功或抛错均不改变 B；到期继续无遗留活动项。两槽四个独立子任务，首个未放行时其余可补位，峰值不超过二；共享写目标仍按序。
- `test/agent-flow-command-{ledger,ipc}.test.ts`：真实 SQLite 账本和注册处理器，覆盖重启、迟到结果、不发布、账本不确定态、有效预算与未准入超时；不是供应商计费实测。
- `test/project-state-repair.test.ts`：隔离目录 + 真实 SQLite，测试删除碰撞、邻居保留、清理重试、批量双故障、损坏恢复副本、重复原子写及回执串画布。窗口发送端为替身，文件监听在 Linux 实测。
- `test/local-agent-{flow-agent-run-access,run-access,interactive-timeout,composite-wait-timeout}.test.ts`：公共服务、MCP 操作发现、模拟 socket、请求编码和回执解析；`test/gateway-window-replacement.test.ts` 模拟旧窗口销毁和重新接入。未用真实模型，未模拟成功绕过授权；无法在禁止绑定 Unix 套接字的容器中证明真实进程间传输，未测 Windows、macOS 唤醒及文件系统行为。
- 新增和复用诊断详见 [日志覆盖](../LOGGING_COVERAGE.md)。未新增对外消息、节点计费、模型自动重试或未授权确认。
